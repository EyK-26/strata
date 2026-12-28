import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

type Step = {
	shell?: string;
	name?: string;
	run?: string;
	uses?: string;
	with?: Record<string, unknown>;
	if?: string;
	'continue-on-error'?: boolean;
};

type Workflow = {
	env?: Record<string, string>;
	permissions?: Record<string, string>;
	jobs: Record<
		string,
		{
			name?: string;
			needs?: unknown;
			if?: string;
			permissions?: Record<string, string>;
			'continue-on-error'?: boolean;
			steps: Step[];
		}
	>;
};

const workflowSource = (name: string) =>
	readFile(join(import.meta.dir, '../../.github/workflows', name), 'utf8');

function hostScimEnvironment(env: Record<string, string | undefined>) {
	const result = Bun.spawnSync(
		[
			'sh',
			join(import.meta.dir, '../../scripts/with-host-env.sh'),
			'sh',
			'-c',
			`printf "%s" "\${SCIM_BEARER_TOKEN-unset}"`,
		],
		{
			cwd: import.meta.dir,
			env: { PATH: process.env.PATH, ...env },
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);

	expect(result.exitCode, result.stderr.toString()).toBe(0);

	return result.stdout.toString().split('\n');
}

test.each(['ci.yml', 'release.yml'])(
	'%s checks lockfile dedupe and pins actions without persisting credentials',
	async (name) => {
		const workflow = Bun.YAML.parse(await workflowSource(name)) as Workflow;

		let dedupeSteps = 0;

		for (const job of Object.values(workflow.jobs)) {
			for (const step of job.steps) {
				const commands = step.run?.split('\n').map((line) => line.trim()) ?? [];

				const dedupe = commands.indexOf('bun dedupe');

				if (dedupe >= 0) {
					dedupeSteps++;
					expect(commands[dedupe + 1]).toBe('git diff --exit-code -- bun.lock');
				}

				if (step.uses) {
					expect(step.uses).toMatch(
						/^(?:[\w-]+\/[\w-]+@[0-9a-f]{40}|\.\/\.github\/actions\/[\w-]+)$/,
					);
				}

				if (step.uses?.startsWith('actions/checkout@')) {
					expect(step.with?.['persist-credentials']).toBe(false);
				}
			}
		}

		expect(dedupeSteps).toBeGreaterThan(0);
	},
);

test('commerce summaries propagate validator failures through tee', async () => {
	const workflow = Bun.YAML.parse(await workflowSource('bench-commerce.yml')) as Workflow;

	const steps =
		workflow.jobs.compare?.steps.filter((step) =>
			step.run?.includes('python3 scripts/bench-commerce.py'),
		) ?? [];

	expect(steps).toHaveLength(2);
	expect(steps.some((step) => step.run?.includes('--fixed-source --wire='))).toBe(true);
	expect(steps.some((step) => step.run?.includes('results/shop.jsonl'))).toBe(true);
	for (const step of steps) {
		expect(step.shell).toBe('bash');
		expect(step['continue-on-error']).not.toBe(true);
		const lines = step.run?.trim().split('\n') ?? [];

		const pipeline = lines.find((line) => line.includes('python3 scripts/bench-commerce.py'));

		expect(pipeline).toBeDefined();
		expect(lines[0]).toBe('set -euo pipefail');
		// Exercise the real pipeline on empty input, without booting the shops or writing a summary.
		const result = Bun.spawnSync(
			['bash', '-e', '-c', `${lines[0]}\n${pipeline?.replace('results/shop.jsonl', '/dev/null')}`],
			{
				cwd: join(import.meta.dir, '../..'),
				env: { PATH: process.env.PATH, file: '/dev/null', GITHUB_STEP_SUMMARY: '/dev/null' },
			},
		);

		expect(result.stderr.toString()).toContain('Invalid or incomplete comparison at empty input');
		expect(result.exitCode).toBe(1);
	}
});

describe('ci.yml quality gate', () => {
	test('the host wrapper, which CI uses too, defaults to the SCIM fixture', async () => {
		expect(hostScimEnvironment({})).toEqual(['strata-scim-test-token']);
	});

	test('the host wrapper preserves explicit and workspace-only SCIM settings', () => {
		expect(hostScimEnvironment({ SCIM_BEARER_TOKEN: 'caller-fixture' })).toEqual([
			'caller-fixture',
		]);
		expect(hostScimEnvironment({ SCIM_BEARER_TOKEN: '' })).toEqual(['']);
		expect(hostScimEnvironment({ SCIM_WORKSPACE_TOKENS: '2:caller-workspace' })).toEqual(['unset']);
		expect(hostScimEnvironment({ APP_ENV: 'production' })).toEqual(['unset']);
	});

	test.each([
		{ APP_ENV: 'production' },
		{ APP_ENV: 'staging' },
		{ APP_ENV: 'typo' },
		{ APP_ENV: 'test', NODE_ENV: ' Production ' },
	])('the host wrapper leaves the SCIM fixture unset for %j', (env) => {
		expect(hostScimEnvironment(env)).toEqual(['unset']);
	});

	test('the application runtime is strata_app on compose, not the postgres service URL', async () => {
		const text = await workflowSource('ci.yml');

		expect(text).toContain('docker compose up -d postgres redis --wait');
		expect(text).not.toMatch(/DATABASE_URL|REDIS_URL/);

		const wrapper = Bun.spawnSync(
			[
				'sh',
				join(import.meta.dir, '../../scripts/with-host-env.sh'),
				'sh',
				'-c',
				'printf "%s\\n%s" "$APP_DATABASE_URL" "$MIGRATION_DATABASE_URL"',
			],
			{ env: { PATH: process.env.PATH }, stdout: 'pipe' },
		);

		expect(wrapper.stdout.toString().split('\n')).toEqual([
			'postgresql://strata_app:dev-strata-app-change-me@localhost:54329/strata_test',
			'postgresql://postgres:dev-postgres-change-me@localhost:54329/strata_test',
		]);
	});

	test.each(['MIGRATION_DATABASE_URL', 'APP_DATABASE_URL'])(
		'the host wrapper puts the database it adds on the server of %s',
		(given) => {
			const wrapper = Bun.spawnSync(
				[
					'sh',
					join(import.meta.dir, '../../scripts/with-host-env.sh'),
					'sh',
					'-c',
					'printf "%s\\n%s" "$APP_DATABASE_URL" "$MIGRATION_DATABASE_URL"',
				],
				{
					env: {
						PATH: process.env.PATH,
						[given]: 'postgresql://own:own@db.example.test:6000/mine',
					},
					stdout: 'pipe',
				},
			);

			for (const url of wrapper.stdout.toString().split('\n')) {
				expect(url).toEndWith('@db.example.test:6000/mine');
			}
		},
	);

	test('the workflows release admission requires run on every push to main', async () => {
		for (const name of ['ci.yml', 'security.yml']) {
			const workflow = Bun.YAML.parse(await workflowSource(name)) as {
				on: { push?: { branches?: string[] } };
			};

			expect(workflow.on.push?.branches).toContain('main');
		}
	});

	test('main pushes require the commercial consumer qualification once', async () => {
		const workflow = Bun.YAML.parse(await workflowSource('ci.yml')) as Workflow;

		const gate = workflow.jobs.test;

		const packages = workflow.jobs.packages;

		const qualification = packages?.steps.find(
			(step) => step.run === 'bun run verify:consumers:built',
		);

		const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);

		expect(steps.filter((step) => step.run?.includes('verify:consumers:built'))).toHaveLength(1);
		expect(qualification?.if).toBe("github.event_name == 'push'");
		expect(qualification?.['continue-on-error']).not.toBe(true);
		expect(packages?.['continue-on-error']).not.toBe(true);
		expect(gate?.needs).toEqual(Object.keys(workflow.jobs).filter((name) => name !== 'test'));
	});
});

describe('release.yml admission', () => {
	test('publication waits for main CI at the tagged commit instead of repeating the suite', async () => {
		const source = await workflowSource('release.yml');

		const workflow = Bun.YAML.parse(source) as Workflow;

		const admission = workflow.jobs['main-ci'];

		const publisher = workflow.jobs['publish-framework'];

		expect(admission).toBeDefined();
		expect(admission?.permissions).toEqual({ actions: 'read', contents: 'read' });
		expect(admission?.['continue-on-error']).not.toBe(true);
		for (const job of [admission, publisher]) {
			expect(job?.steps.find((step) => step.uses?.startsWith('actions/checkout@'))?.with?.ref).toBe(
				`refs/tags/\${{ env.RELEASE_TAG }}`,
			);
		}

		expect(admission?.steps.some((step) => step.run === 'bun scripts/await-release-ci.ts')).toBe(
			true,
		);

		expect(publisher).toBeDefined();
		expect(publisher?.needs).toEqual(['main-ci']);
		expect(admission?.if).toBeUndefined();
		expect(publisher?.if).toBeUndefined();
		expect(publisher?.['continue-on-error']).not.toBe(true);

		const steps = publisher?.steps ?? [];

		const buildIndex = steps.findIndex((step) => step.run === 'bun run build:packages');

		const dryRunIndex = steps.findIndex(
			(step) => step.run === 'bun scripts/release-publication.ts dry-run',
		);

		const publishIndex = steps.findIndex(
			(step) => step.run === 'bun scripts/release-publication.ts publish',
		);

		expect(buildIndex).toBeGreaterThan(-1);
		expect(dryRunIndex).toBeGreaterThan(buildIndex);
		expect(publishIndex).toBeGreaterThan(dryRunIndex);
		for (const step of [...(admission?.steps ?? []), steps[dryRunIndex], steps[publishIndex]]) {
			expect(step?.if).toBeUndefined();
			expect(step?.['continue-on-error']).not.toBe(true);
		}

		// The suite runs once, in CI; the release does not start services to repeat it.
		expect(source).not.toContain('validate:ci');
		expect(source).not.toContain('docker compose up');
	});

	test('the GitHub release waits for publication, so for main CI too', async () => {
		const workflow = Bun.YAML.parse(await workflowSource('release.yml')) as Workflow;

		expect(workflow.jobs['github-release']?.needs).toEqual(['publish-framework']);
	});

	test('the release publishes no container image', async () => {
		const source = await workflowSource('release.yml');

		expect(source).not.toContain('ghcr.io');
		expect(source).not.toContain('docker push');
	});

	test('release permissions are limited to what each job needs', async () => {
		const workflow = Bun.YAML.parse(await workflowSource('release.yml')) as Workflow;

		expect(workflow.permissions).toEqual({});
		expect(workflow.jobs['github-release']?.permissions).toEqual({ contents: 'write' });
		expect(Object.keys(workflow.jobs).sort()).toEqual([
			'github-release',
			'main-ci',
			'publish-framework',
		]);
		expect(workflow.jobs['publish-framework']?.permissions).toEqual({
			contents: 'read',
			'id-token': 'write',
		});
	});
});
