import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

interface Step {
	name?: string;
	uses?: string;
	run?: string;
	with?: Record<string, unknown>;
	'continue-on-error'?: boolean;
}

interface Job {
	if?: string;
	needs?: string[];
	permissions?: Record<string, string>;
	strategy?: {
		'fail-fast'?: boolean;
		matrix: { include: { phase: string; shard: string }[] };
	};
	steps: Step[];
	'continue-on-error'?: boolean;
}

interface Workflow {
	permissions: Record<string, string>;
	jobs: Record<string, Job>;
}

const root = join(import.meta.dir, '../..');

async function workflow(name: string): Promise<Workflow> {
	const source = await readFile(join(root, '.github/workflows', name), 'utf8');

	return Bun.YAML.parse(source) as Workflow;
}

function job(config: Workflow, name: string): Job {
	const selected = config.jobs[name];

	expect(selected).toBeDefined();

	if (!selected) {
		throw new Error(`Required CI job missing: ${name}`);
	}

	return selected;
}

test('PR workflows have read-only checkout authority and no optional checks', async () => {
	for (const name of ['ci.yml', 'security.yml']) {
		const config = await workflow(name);

		expect(config.permissions).toEqual({ contents: 'read' });
		for (const selected of Object.values(config.jobs)) {
			expect(selected.permissions).toBeUndefined();
			expect(selected['continue-on-error']).not.toBe(true);
			for (const step of selected.steps) {
				expect(step['continue-on-error']).not.toBe(true);

				if (step.uses?.startsWith('actions/checkout@')) {
					expect(step.with?.['persist-credentials']).toBe(false);
				}
			}
		}
	}
});

test('one build feeds every package-consuming phase from this workflow run', async () => {
	const config = await workflow('ci.yml');

	const builds = job(config, 'build').steps.filter((step) => step.run === 'bun run build:packages');

	expect(builds).toHaveLength(1);
	for (const name of ['static', 'packages', 'coverage', 'e2e', 'qualification', 'redis-minimum']) {
		const selected = job(config, name);

		expect(selected.needs).toEqual(['build']);
		const download = selected.steps.find((step) =>
			step.uses?.startsWith('actions/download-artifact@'),
		);

		expect(download?.with).toEqual({
			name: 'package-builds',
			path: '.ci-build',
		});
		expect(selected.steps.some((step) => step.run === 'tar -xzf .ci-build/packages.tgz')).toBe(
			true,
		);
		expect(selected.steps.some((step) => /bun run build:/.test(step.run ?? ''))).toBe(false);
	}

	expect(config.jobs['test-parallel']).toBeUndefined();
	const aggregate = job(config, 'test');

	expect(aggregate.needs).toEqual([
		'docker-install',
		'static',
		'packages',
		'coverage',
		'e2e',
		'qualification',
		'redis-minimum',
	]);
	expect(aggregate.if).toMatch(/^\$\{\{ always\(\) \}\}$/);
	expect(aggregate.steps).toHaveLength(1);
	expect(aggregate.steps[0]?.run).toContain('test "$result" = success || exit 1');
});

test('coverage, all E2E phases, native qualification and Docker remain mandatory', async () => {
	const config = await workflow('ci.yml');

	const commands = (name: string) =>
		job(config, name)
			.steps.map((step) => step.run ?? '')
			.join('\n');

	expect(commands('static')).toContain('bun run validate:static');
	expect(commands('static')).toContain('bun run release:check');
	expect(commands('packages')).toContain('bun run verify:packages:built');
	expect(commands('packages')).toContain('bun run verify:generated-app:built');
	expect(commands('packages')).toContain('bun scripts/release-publication.ts dry-run');
	expect(commands('packages')).toContain('bun run smoke:extras');
	expect(commands('coverage')).toContain('bun run test:coverage');
	expect(commands('qualification')).toContain('bun run test:qualification');
	expect(commands('qualification')).toContain('docker compose up -d postgres --wait');
	expect(commands('docker-install')).toContain('docker build --pull --target install');

	const e2e = job(config, 'e2e');

	expect(e2e.strategy?.['fail-fast']).toBe(false);
	expect(e2e.strategy?.matrix.include.map(({ phase, shard }) => ({ phase, shard }))).toEqual([
		{ phase: 'serial', shard: '1/2' },
		{ phase: 'serial', shard: '2/2' },
		{ phase: 'parallel', shard: '' },
	]);
	for (const name of ['coverage', 'e2e']) {
		expect(commands(name)).toContain('docker compose up -d postgres redis --wait');
		expect(commands(name)).toContain('playwright install --with-deps chromium');
		expect(commands(name)).toContain('STRATA_SCHEMA=fixture bun run cli migrate:fresh --seed');
	}

	const security = await workflow('security.yml');

	expect(
		job(security, 'sast').steps.some((step) => step.uses?.startsWith('aquasecurity/trivy-action@')),
	).toBe(true);
	expect(
		job(security, 'sast').steps.some((step) => step.uses?.startsWith('semgrep/semgrep-action@')),
	).toBe(true);
	expect(
		job(security, 'sast').steps.some(
			(step) => step.run?.includes('bun audit') && step.run.includes('scripts/security-scan.sh'),
		),
	).toBe(true);
	expect(
		Object.values(config.jobs)
			.flatMap((entry) => entry.steps)
			.some((step) => /bun (?:run deps:audit|audit)/.test(step.run ?? '')),
	).toBe(false);
});

test('the Redis suites run against the documented minimum Redis with the fixture password', async () => {
	const config = await workflow('ci.yml');

	const commands = job(config, 'redis-minimum')
		.steps.map((step) => step.run ?? '')
		.join('\n');

	expect(commands).toContain(
		'docker compose --profile redis-minimum up -d postgres redis-minimum --wait',
	);
	expect(commands).toContain("sed -n 's/^redis_version://p'");
	expect(commands).toContain('case "$version" in 7.0.*) ;; *) exit 1 ;; esac');
	expect(commands).toContain('STRATA_SCHEMA=fixture bun run cli migrate:fresh --seed');
	expect(commands).toContain('scripts/with-host-env.sh bun scripts/related-tests.ts --redis --run');
	expect(commands).not.toMatch(/docker compose[^\n]* redis(?:\s|$)/);

	const compose = Bun.YAML.parse(await readFile(join(root, 'docker-compose.yml'), 'utf8')) as {
		services: Record<
			string,
			{
				image?: string;
				extends?: { service: string };
				profiles?: string[];
				container_name?: string;
			}
		>;
	};

	const minimum = compose.services['redis-minimum'];

	// The same password, port and health check as the default Redis, on the oldest server.
	expect(minimum).toEqual({
		extends: { service: 'redis' },
		image: 'redis:7.0-alpine',
		container_name: 'strata-redis-minimum',
		profiles: ['redis-minimum'],
	});
	expect(commands).toContain('docker exec strata-redis-minimum');

	for (const doc of ['docs/QUEUES.md', 'docs/REDIS-CACHE.md', 'docs/PRODUCTION.md']) {
		expect(await readFile(join(root, doc), 'utf8')).toContain('Redis 7.0 or newer');
	}
});

test('built verification preserves cold imports and the full coverage directories', async () => {
	const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));

	expect(manifest.scripts['verify:framework:built']).toContain('verify-core-cold-imports.ts');
	expect(manifest.scripts['validate:ci']).toBe(
		'bun run build:packages && bun run validate:ci:built',
	);
	expect(manifest.scripts['validate:ci:built']).toContain('bun run test:qualification');
	expect(manifest.scripts['test:qualification']).toContain(
		'bun test --isolate tests/qualification',
	);
	const source = await readFile(join(root, 'scripts/assert-core-coverage.ts'), 'utf8');

	expect(source).toContain("'tests/unit'");
	expect(source).toContain("'tests/integration'");
	expect(source).not.toContain('bunSqlTimers');
	const qualification = await readFile(
		join(root, 'tests/qualification/bunSqlTimers.qualification.test.ts'),
		'utf8',
	);

	expect(qualification).toContain('await Bun.sleep(31_600)');
	expect(qualification).toContain("name: 'native Bun.SQL'");
	expect(qualification).toContain("name: 'public createBunSqlPool'");
	expect(qualification).not.toContain('test.skip');
});

test('release qualification fails closed through host, commercial and pairwise checks', async () => {
	const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));

	expect(manifest.scripts['release:qualify']).toBe(
		'bun install --frozen-lockfile && bun run validate:host && bun run verify:consumers:built',
	);
	expect(manifest.scripts['verify:consumers:built']).toBe(
		'scripts/with-host-env.sh bun scripts/verify-commercial-app.ts && scripts/with-host-env.sh bun scripts/verify-starter-pairwise.ts',
	);
	expect(manifest.scripts['release:admission']).toBe(
		'bun scripts/verify-release-ready.ts --require-ci',
	);
});
