import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

type Step = {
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
			`printf "%s\\n%s" "\${FEATURE_SCIM-unset}" "\${SCIM_BEARER_TOKEN-unset}"`,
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

test.each(['ci.yml', 'security.yml', 'release.yml'])(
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
					expect(step.uses).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40}$/);
				}

				if (step.uses?.startsWith('actions/checkout@')) {
					expect(step.with?.['persist-credentials']).toBe(false);
				}
			}
		}

		expect(dedupeSteps).toBeGreaterThan(0);
	},
);

describe('ci.yml quality gate', () => {
	test('the local host wrapper defaults to the CI SCIM fixture', async () => {
		const workflow = Bun.YAML.parse(await workflowSource('ci.yml')) as Workflow;

		const feature = workflow.env?.FEATURE_SCIM ?? '';

		const token = workflow.env?.SCIM_BEARER_TOKEN ?? '';

		expect(feature).toBe('true');
		expect(token).toBeTruthy();
		expect(hostScimEnvironment({})).toEqual([feature, token]);
	});

	test('the host wrapper preserves explicit and tenant-only SCIM settings', () => {
		expect(hostScimEnvironment({ FEATURE_SCIM: 'false' })).toEqual(['false', 'unset']);
		expect(hostScimEnvironment({ SCIM_BEARER_TOKEN: 'caller-fixture' })).toEqual([
			'true',
			'caller-fixture',
		]);
		expect(hostScimEnvironment({ SCIM_BEARER_TOKEN: '' })).toEqual(['true', '']);
		expect(hostScimEnvironment({ SCIM_TENANT_TOKENS: '2:caller-tenant' })).toEqual([
			'true',
			'unset',
		]);
	});

	test.each([
		{ APP_ENV: 'production' },
		{ APP_ENV: 'staging' },
		{ APP_ENV: 'typo' },
		{ APP_ENV: 'test', NODE_ENV: ' Production ' },
	])('the host wrapper leaves the SCIM fixture unset for %j', (env) => {
		expect(hostScimEnvironment(env)).toEqual(['unset', 'unset']);
	});

	test('the existing coverage job provides the test-parallel required check', async () => {
		const workflow = Bun.YAML.parse(await workflowSource('ci.yml')) as Workflow;

		const coverage = workflow.jobs.coverage;

		expect(coverage?.name).toBe('test-parallel');
		expect(coverage?.steps).toContainEqual({
			name: 'Full unit and integration coverage',
			run: 'scripts/with-host-env.sh bun run test:coverage',
		});
		expect(workflow.jobs.test?.needs).toContain('coverage');
	});

	test('The application runtime is strata_app on compose, not the postgres service URL', async () => {
		const text = await workflowSource('ci.yml');

		expect(text).toContain('docker compose up -d postgres redis --wait');
		expect(text).toContain(
			'DATABASE_URL: postgresql://postgres:dev-postgres-change-me@localhost:54329/strata_fixture_test',
		);
		expect(text).toContain(
			'MIGRATION_DATABASE_URL: postgresql://postgres:dev-postgres-change-me@localhost:54329/strata_test',
		);
		expect(text).toContain(
			'APP_DATABASE_URL: postgresql://strata_app:dev-strata-app-change-me@localhost:54329/strata_test',
		);
		expect(text).not.toMatch(/APP_DATABASE_URL: postgresql:\/\/postgres:/);
		expect(text).not.toContain('@localhost:5432/strata_fixture');
		expect(text).not.toContain('@localhost:5432/strata_test');
	});

	test('the workflows release admission requires run on every push to main', async () => {
		for (const name of ['ci.yml', 'security.yml']) {
			const workflow = Bun.YAML.parse(await workflowSource(name)) as {
				on: { push?: { branches?: string[] } };
			};

			expect(workflow.on.push?.branches).toContain('main');
		}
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

		const tagCheckIndex = (admission?.steps ?? []).findIndex(
			(step) => step.name === 'Check tag matches package versions',
		);

		const awaitIndex = (admission?.steps ?? []).findIndex(
			(step) => step.run === 'bun scripts/await-release-ci.ts',
		);

		expect(tagCheckIndex).toBeGreaterThan(-1);
		expect(awaitIndex).toBeGreaterThan(tagCheckIndex);

		expect(publisher).toBeDefined();
		expect(publisher?.needs).toEqual(['main-ci']);
		expect(publisher?.if).toBe(admission?.if);
		expect(publisher?.['continue-on-error']).not.toBe(true);

		const steps = publisher?.steps ?? [];

		const dryRunIndex = steps.findIndex(
			(step) => step.run === 'bun scripts/release-publication.ts dry-run',
		);

		const publishIndex = steps.findIndex(
			(step) => step.run === 'bun scripts/release-publication.ts publish',
		);

		expect(dryRunIndex).toBeGreaterThan(-1);
		expect(publishIndex).toBeGreaterThan(dryRunIndex);
		for (const step of [...(admission?.steps ?? []), steps[dryRunIndex], steps[publishIndex]]) {
			expect(step?.if).toBeUndefined();
			expect(step?.['continue-on-error']).not.toBe(true);
		}

		// The suite runs once, in CI; the release does not start services to repeat it.
		expect(source).not.toContain('validate:ci');
		expect(source).not.toContain('docker compose up');
		expect(source).not.toContain('recovery_run_id');
		expect(source).not.toContain('release-archives');
	});

	test('the GitHub release and container image wait for publication, so for main CI too', async () => {
		const workflow = Bun.YAML.parse(await workflowSource('release.yml')) as Workflow;

		expect(workflow.jobs['github-release']?.needs).toEqual(['publish-framework']);
		expect(workflow.jobs.container?.needs).toEqual(['publish-framework']);
	});

	test('release permissions are limited to what each job needs', async () => {
		const workflow = Bun.YAML.parse(await workflowSource('release.yml')) as Workflow;

		expect(workflow.permissions).toEqual({});
		expect(workflow.jobs['github-release']?.permissions).toEqual({ contents: 'write' });
		expect(workflow.jobs.container?.permissions).toEqual({ contents: 'read', packages: 'write' });
		expect(workflow.jobs['publish-framework']?.permissions).toEqual({
			contents: 'read',
			'id-token': 'write',
		});
	});
});
