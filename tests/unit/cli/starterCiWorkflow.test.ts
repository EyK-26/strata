import { afterEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../../packages/strata-starter/src/parseArgs.ts';

const tempDirectories: string[] = [];

afterEach(async () => {
	while (tempDirectories.length > 0) {
		await rm(tempDirectories.pop() ?? '', { recursive: true, force: true });
	}
});

async function generate(argv: string[]): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), 'strata-ci-workflow-'));

	tempDirectories.push(directory);
	const flags = parseCreateStrataArgs(argv);

	const name = flags.projectName ?? 'app';

	generateProject({
		projectName: name,
		targetDir: join(directory, name),
		layers: layersFromFlags(flags),
		templateRoot: resolveTemplateRoot(),
	});

	return join(directory, name);
}

/** `KEY=value` lines of a dotenv file whose key starts with TEST_. */
function testSettings(content: string): Record<string, string> {
	return Object.fromEntries(
		[...content.matchAll(/^(TEST_[A-Z_]+)=(.*)$/gm)].map((match) => [match[1], match[2]]),
	);
}

test('--ci takes github, inline or as the next argument, and nothing else', () => {
	expect(parseCreateStrataArgs(['app', '--ci', 'github']).ci).toBe('github');
	expect(parseCreateStrataArgs(['app', '--ci=github']).ci).toBe('github');
	expect(parseCreateStrataArgs(['app']).ci).toBeUndefined();
	expect(() => parseCreateStrataArgs(['app', '--ci=gitlab'])).toThrow(
		'Unknown ci "gitlab". Expected github.',
	);
});

test('apps without --ci get no workflow', async () => {
	const app = await generate(['plain', '--yes']);

	expect(existsSync(join(app, '.github'))).toBe(false);
	expect(JSON.parse(await readFile(join(app, 'strata.layers.json'), 'utf8')).layers.ci).toBe(
		undefined,
	);
});

for (const rls of [false, true]) {
	test(`the GitHub workflow migrates and tests the .env.example test databases (rls=${rls})`, async () => {
		const app = await generate([
			'ci-app',
			`--tenancy=${rls ? 'rls' : 'none'}`,
			'--ci',
			'github',
			'--yes',
		]);

		const workflow = await readFile(join(app, '.github/workflows/ci.yml'), 'utf8');

		const parsed = Bun.YAML.parse(workflow) as {
			jobs: {
				test: {
					services: { postgres: { image: string; env: Record<string, string> } };
					env: Record<string, string>;
					steps: Array<{ run?: string; uses?: string }>;
				};
			};
		};

		const job = parsed.jobs.test;

		expect(job.services.postgres.image).toBe('postgres:19.0');
		expect(job.services.postgres.env.POSTGRES_DB).toBe('ci_app');
		// The workflow uses the very URLs a developer has in .env.
		expect(job.env).toEqual(testSettings(await readFile(join(app, '.env.example'), 'utf8')));
		const runs = job.steps.flatMap((step) => (step.run ? [step.run] : []));

		expect(runs.slice(0, 4)).toEqual([
			'bun install --frozen-lockfile',
			'bun strata env:init',
			'bun run check',
			'bun run format:check',
		]);
		expect(runs.slice(4)).toEqual(['bun run db:migrate:test', 'bun test']);
		expect(
			job.steps.filter((step) => step.uses).every(({ uses }) => /@[a-f0-9]{40}$/.test(uses ?? '')),
		).toBe(true);
		expect(existsSync(join(app, 'db/ensure-postgres-app-role.sql'))).toBe(true);
		expect(JSON.parse(await readFile(join(app, 'strata.layers.json'), 'utf8')).layers.ci).toBe(
			'github',
		);
		expect(await readFile(join(app, 'README.md'), 'utf8')).toContain(
			'`.github/workflows/ci.yml` runs the same steps',
		);
	});
}

test('the feature plan refuses a CI provider other than GitHub', () => {
	// Layers parsed from JSON, as an untyped caller passes them.
	const layers = JSON.parse(
		JSON.stringify({ ...layersFromFlags(parseCreateStrataArgs(['app'])), ci: 'gitlab' }),
	);

	expect(() => compileStarterFeatures(layers)).toThrow(
		'Invalid CI setting: only github is supported.',
	);
});

test('GitHub CI provides a disposable Redis service when a Redis driver is generated', async () => {
	const app = await generate([
		'redis-ci',
		'--cache=redis',
		'--queue=redis',
		'--ci=github',
		'--yes',
	]);

	const workflow = await readFile(join(app, '.github/workflows/ci.yml'), 'utf8');

	const example = await readFile(join(app, 'tests/http.test.ts'), 'utf8');

	expect(workflow).toContain('redis:8.12-alpine');
	expect(workflow).toContain('TEST_REDIS_URL: redis://127.0.0.1:6380');
	expect(workflow).toContain('timeout-minutes: 10');
	expect(workflow).toContain('cancel-in-progress: true');
	expect(example).toContain('app.worker.processNext()');
	expect(example).toContain('CORE_CACHE_TOKEN');
});
