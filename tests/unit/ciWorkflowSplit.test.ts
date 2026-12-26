/**
 * Invariants of the CI, Security and Release workflows. Job layouts and step lists may change
 * freely; these rules may not.
 */
import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

interface Step {
	if?: string;
	uses?: string;
	run?: string;
	with?: Record<string, unknown>;
	env?: Record<string, string>;
	'continue-on-error'?: boolean;
}

interface Job {
	name?: string;
	if?: string;
	needs?: string | string[];
	outputs?: Record<string, string>;
	permissions?: Record<string, string>;
	'timeout-minutes'?: number;
	'continue-on-error'?: boolean;
	steps: Step[];
}

interface Workflow {
	permissions: Record<string, string>;
	concurrency?: { group: string; 'cancel-in-progress': string };
	jobs: Record<string, Job>;
}

const root = join(import.meta.dir, '../..');

const WORKFLOWS = ['ci.yml', 'security.yml', 'release.yml'] as const;

async function workflow(name: string): Promise<Workflow> {
	return Bun.YAML.parse(await readFile(join(root, '.github/workflows', name), 'utf8')) as Workflow;
}

async function setupAction(): Promise<{ runs: { steps: Step[] } }> {
	return Bun.YAML.parse(await readFile(join(root, '.github/actions/setup/action.yml'), 'utf8')) as {
		runs: { steps: Step[] };
	};
}

function needsOf(job: Job): string[] {
	return job.needs === undefined ? [] : [job.needs].flat();
}

/** A GitHub Actions expression, written out as the workflow file holds it. */
function gh(body: string): string {
	return ['$', '{{ ', body, ' }}'].join('');
}

const FULL_SCOPE = "needs.changes.outputs.scope == 'full'";

test.each(WORKFLOWS)('%s: every job has a timeout and every need names a job', async (name) => {
	const config = await workflow(name);

	for (const [key, job] of Object.entries(config.jobs)) {
		expect({ key, timeout: typeof job['timeout-minutes'] }).toEqual({ key, timeout: 'number' });
		for (const need of needsOf(job)) {
			expect(Object.keys(config.jobs)).toContain(need);
		}
	}
});

test('actions are pinned by commit, or are this repository’s own composite action', async () => {
	const steps = [
		...(await Promise.all(WORKFLOWS.map(workflow))).flatMap((config) =>
			Object.values(config.jobs).flatMap((job) => job.steps),
		),
		...(await setupAction()).runs.steps,
	];

	for (const { uses } of steps) {
		if (uses !== undefined) {
			expect(uses).toMatch(/^(?:[\w-]+\/[\w-]+@[0-9a-f]{40}|\.\/\.github\/actions\/[\w-]+)$/);
		}
	}
});

test('PR workflows have read-only checkout authority and no optional checks', async () => {
	for (const name of ['ci.yml', 'security.yml']) {
		const config = await workflow(name);

		expect(config.permissions).toEqual({ contents: 'read' });
		for (const job of Object.values(config.jobs)) {
			expect(job.permissions).toBeUndefined();
			expect(job['continue-on-error']).not.toBe(true);
			for (const step of job.steps) {
				expect(step['continue-on-error']).not.toBe(true);

				if (step.uses?.startsWith('actions/checkout@')) {
					expect(step.with?.['persist-credentials']).toBe(false);
				}
			}
		}
	}
});

test('the required checks are CI `test` and Security `sast`', async () => {
	const ci = await workflow('ci.yml');

	const security = await workflow('security.yml');

	// The ruleset requires these two contexts by job name, so neither may be renamed.
	expect(ci.jobs.test?.name).toBeUndefined();
	expect(security.jobs.sast?.name).toBeUndefined();
	expect(security.jobs.sast?.if).toBeUndefined();
});

test('the test gate needs every other CI job, so no job can escape it', async () => {
	const config = await workflow('ci.yml');

	const gate = config.jobs.test;

	expect(gate?.if).toBe(gh('!cancelled()'));
	expect(needsOf(gate ?? { steps: [] }).sort()).toEqual(
		Object.keys(config.jobs)
			.filter((key) => key !== 'test')
			.sort(),
	);
});

test('a documentation-only change still compiles the guide samples', async () => {
	const config = await workflow('ci.yml');

	const steps = config.jobs.static?.steps ?? [];

	expect(needsOf(config.jobs.static ?? { steps: [] })).toContain('changes');
	expect(steps.find((step) => step.run === 'bun run verify:docs-samples')?.if).toBe(
		"needs.changes.outputs.scope == 'docs'",
	);
});

test('only service-backed jobs are skipped for documentation-only changes', async () => {
	const config = await workflow('ci.yml');

	expect(config.jobs.changes?.outputs?.scope).toBe(gh('steps.scope.outputs.scope'));
	expect(config.jobs.changes?.if).toBeUndefined();
	expect(config.jobs.static?.if).toBeUndefined();
	for (const [key, job] of Object.entries(config.jobs)) {
		if (key === 'test' || job.if === undefined) {
			continue;
		}

		expect({ key, if: job.if, needs: needsOf(job).includes('changes') }).toEqual({
			key,
			if: FULL_SCOPE,
			needs: true,
		});
	}
});

test('each suite runs exactly once per CI run', async () => {
	const config = await workflow('ci.yml');

	const commands = Object.values(config.jobs)
		.flatMap((job) => job.steps)
		.map((step) => step.run ?? '')
		.join('\n');

	for (const suite of [
		'bun run unit',
		'bun run validate:static',
		'bun run verify:packages:built',
		'bun run verify:generated-app:built',
		'bun scripts/release-publication.ts dry-run',
		'bun run smoke:extras',
		'bun run test:coverage',
		'bun run test:e2e',
		'bun run test:qualification',
	]) {
		expect({ suite, runs: commands.split(suite).length - 1 }).toEqual({ suite, runs: 1 });
	}
});

test('the security job scans secrets, dependencies and repository patterns', async () => {
	const steps = (await workflow('security.yml')).jobs.sast?.steps ?? [];

	expect(steps.some((step) => step.uses?.startsWith('aquasecurity/trivy-action@'))).toBe(true);
	expect(steps.map((step) => step.run)).toEqual(
		expect.arrayContaining(['bun audit', 'sh scripts/security-scan.sh']),
	);
});

test('coverage spans the unit and integration suites and leaves qualification out', async () => {
	const source = await readFile(join(root, 'scripts/assert-core-coverage.ts'), 'utf8');

	expect(source).toContain("'tests/unit'");
	expect(source).toContain("'tests/integration'");
	expect(source).not.toContain('qualification');
});

test('only pull request runs are replaced by newer pushes', async () => {
	for (const [name, prefix] of [
		['ci.yml', 'ci'],
		['security.yml', 'security'],
	] as const) {
		const config = await workflow(name);

		expect(config.concurrency).toEqual({
			group: `${prefix}-${gh('github.event.pull_request.number || github.sha')}`,
			'cancel-in-progress': gh("github.event_name == 'pull_request'"),
		});
	}
});

describe('the test gate', () => {
	async function gate(
		scope: string,
		results: Record<string, string>,
		event = 'pull_request',
	): Promise<number | null> {
		const config = await workflow('ci.yml');

		const step = config.jobs.test?.steps[0];

		expect(step?.env).toEqual({
			SCOPE: gh('needs.changes.outputs.scope'),
			NEEDS: gh('toJSON(needs)'),
		});
		const needs = Object.fromEntries(
			Object.entries(results).map(([key, result]) => [key, { result, outputs: {} }]),
		);

		const child = Bun.spawnSync(['bash', '-e', '-c', step?.run ?? 'exit 99'], {
			env: {
				PATH: process.env.PATH,
				GITHUB_EVENT_NAME: event,
				SCOPE: scope,
				NEEDS: JSON.stringify(needs),
			},
			stdout: 'ignore',
		});

		return child.exitCode;
	}

	const always = { changes: 'success', static: 'success' };

	const service = (result: string) => ({ packages: result, coverage: result, e2e: result });

	test('passes a full run only when every job succeeded', async () => {
		expect(await gate('full', { ...always, ...service('success') })).toBe(0);
		for (const result of ['skipped', 'failure', 'cancelled']) {
			expect(await gate('full', { ...always, ...service('success'), e2e: result })).toBe(1);
		}
	});

	test('main requires full validation with every service job successful', async () => {
		const complete = { ...always, ...service('success') };

		expect(await gate('full', complete, 'push')).toBe(0);
		for (const job of Object.keys(service('success'))) {
			for (const result of ['skipped', 'failure', 'cancelled']) {
				expect(await gate('full', { ...complete, [job]: result }, 'push')).toBe(1);
			}
		}

		for (const event of ['push', 'workflow_dispatch', '']) {
			expect(await gate('docs', { ...always, ...service('skipped') }, event)).toBe(1);
			expect(await gate('docs', complete, event)).toBe(1);
		}
	});

	test('passes a documentation pull request whose service-backed jobs were skipped', async () => {
		expect(await gate('docs', { ...always, ...service('skipped') })).toBe(0);
		expect(await gate('docs', { ...always, ...service('success') })).toBe(0);
		expect(await gate('docs', { ...always, ...service('skipped'), packages: 'failure' })).toBe(1);
	});

	test('never passes without the classification and the static job', async () => {
		expect(await gate('docs', { ...always, static: 'skipped', ...service('skipped') })).toBe(1);
		expect(await gate('docs', { ...always, changes: 'failure', ...service('skipped') })).toBe(1);
		expect(await gate('docs', { ...always, static: 'failure', ...service('skipped') })).toBe(1);
		expect(await gate('', { ...always, ...service('skipped') })).toBe(1);
		expect(await gate('other', { ...always, ...service('success') })).toBe(1);
	});
});
