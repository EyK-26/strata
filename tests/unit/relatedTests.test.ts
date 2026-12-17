import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import {
	affectedTests,
	buildImporters,
	changedFiles,
	type GitRunner,
	redisSuites,
	resolveSpecifier,
	runRelatedTests,
} from '../../scripts/related-tests.ts';

const repository = join(import.meta.dir, '../..');

const at = (path: string) => join(repository, path);

describe('related tests', () => {
	test('resolves relative, wildcard-alias and exact-alias specifiers to repository files', () => {
		const from = at('src/bootstrap/application.ts');

		expect(resolveSpecifier(from, './env')).toBe(at('src/bootstrap/env.ts'));
		expect(resolveSpecifier(from, '@getstrata/core/config/envSchema')).toBe(
			at('src/core/config/envSchema.ts'),
		);
		expect(resolveSpecifier(from, '#strata-orm-runtime')).toBe(
			at('src/core/database/ormRuntime.ts'),
		);
		expect(resolveSpecifier(from, 'node:path')).toBeUndefined();
		expect(resolveSpecifier(from, './missing-module')).toBeUndefined();
	});

	test('follows importers transitively and keeps only unit and integration tests', () => {
		const importers = new Map([
			[at('src/a.ts'), new Set([at('src/b.ts')])],
			[at('src/b.ts'), new Set([at('tests/unit/b.test.ts'), at('tests/e2e/b.test.ts')])],
			[at('src/c.ts'), new Set([at('tests/integration/c.integration.test.ts')])],
		]);

		expect(affectedTests([at('src/a.ts')], importers)).toEqual(['tests/unit/b.test.ts']);
		expect(affectedTests([at('src/a.ts'), at('src/c.ts')], importers)).toEqual([
			'tests/integration/c.integration.test.ts',
			'tests/unit/b.test.ts',
		]);
		expect(affectedTests([at('tests/unit/own.test.ts')], new Map())).toEqual([
			'tests/unit/own.test.ts',
		]);
	});

	test('selects the integration suites that connect to the Redis at REDIS_URL', async () => {
		expect(
			redisSuites([
				[at('tests/integration/b.test.ts'), "const url = process.env.REDIS_URL ?? '';"],
				[
					at('tests/integration/a.test.ts'),
					"import { redisTest } from '../helpers/infrastructure';",
				],
				[at('tests/integration/c.test.ts'), "config.set(KEY, env['REDIS_URL']);"],
				[at('tests/integration/d.test.ts'), 'if (redisReachable) {}'],
				// Clearing, forwarding or naming the variable does not use the server.
				[at('tests/integration/cleared.test.ts'), "spawn({ env: { REDIS_URL: '' } });"],
				[at('tests/integration/listed.test.ts'), "const keys = ['REDIS_URL'];"],
				[at('tests/integration/config.test.ts'), "config.set(REDIS_URL_CONFIG_KEY, '');"],
				[at('tests/integration/prefix.test.ts'), 'process.env.REDIS_URL_OVERRIDE;'],
				// Only integration suites: unit tests use fakes, helpers are not suites.
				[at('tests/unit/redis.test.ts'), 'process.env.REDIS_URL;'],
				[at('tests/helpers/redis.ts'), 'process.env.REDIS_URL;'],
				[at('tests/e2e/redis.test.ts'), 'process.env.REDIS_URL;'],
			]),
		).toEqual([
			'tests/integration/a.test.ts',
			'tests/integration/b.test.ts',
			'tests/integration/c.test.ts',
			'tests/integration/d.test.ts',
		]);

		const repositorySuites: Array<[string, string]> = [];

		for await (const path of new Bun.Glob('tests/integration/**/*.test.ts').scan(repository)) {
			repositorySuites.push([at(path), await Bun.file(at(path)).text()]);
		}

		const selected = redisSuites(repositorySuites);

		for (const suite of [
			'tests/integration/redisCache.integration.test.ts',
			'tests/integration/redisStreams.integration.test.ts',
			'tests/integration/throttle.integration.test.ts',
			'tests/integration/schedulerLeases.integration.test.ts',
			'tests/integration/queueQuarantine.integration.test.ts',
		]) {
			expect(selected).toContain(suite);
		}

		expect(selected).not.toContain('tests/integration/cli/starterGenerate.test.ts');
	});

	test('reads imports past a shebang and reports a source it cannot scan instead of skipping it', () => {
		const { importers, unscanned } = buildImporters([
			[at('scripts/tool.ts'), "#!/usr/bin/env bun\nimport '../src/bootstrap/env';"],
			[at('scripts/broken.ts'), 'import { a from "../src/bootstrap/env";'],
		]);

		expect(importers).toEqual(
			new Map([[at('src/bootstrap/env.ts'), new Set([at('scripts/tool.ts')])]]),
		);
		expect(unscanned).toEqual(['scripts/broken.ts']);
	});

	test('unit-only selection never resets fixtures or changes the parent environment', async () => {
		const env = { APP_ENV: 'test' };

		const file = 'tests/unit/cli/devDiscovery.test.ts';

		const calls: string[][] = [];

		const result = await runRelatedTests(
			[file],
			env,
			async () => {
				throw new Error('unexpected fixture reset');
			},
			(args, child) => {
				calls.push(args);
				expect(child.SKIP_FIXTURE_TEST_BOOTSTRAP).toBe('1');

				return 0;
			},
		);

		expect(result).toBe(0);
		expect(calls).toEqual([['test', '--isolate', file]]);
		expect(env).toEqual({ APP_ENV: 'test' });
	});

	test('integration CLI tests share a single prepared fixture and keep isolation', async () => {
		const unit = 'tests/unit/relatedTests.test.ts';

		const cli = 'tests/integration/cli/queueCommands.test.ts';

		const service = 'tests/integration/redisStreams.integration.test.ts';

		const events: string[][] = [];

		const result = await runRelatedTests(
			[cli, unit, service],
			{ APP_ENV: 'test' },
			async (env) => {
				expect(env.SKIP_FIXTURE_TEST_BOOTSTRAP).toBeUndefined();
				events.push(['prepare']);

				return { ...env, SKIP_FIXTURE_TEST_BOOTSTRAP: '1' };
			},
			(args, child) => {
				events.push(args);
				expect(child.SKIP_FIXTURE_TEST_BOOTSTRAP).toBe('1');

				return args.includes(cli) ? 3 : 0;
			},
		);

		expect(result).toBe(3);
		expect(events).toEqual([
			['test', '--isolate', unit],
			['prepare'],
			['test', '--isolate', cli, service],
		]);
	});

	test('a failed unit run or an unavailable fixture prevents integration startup', async () => {
		const unit = 'tests/unit/relatedTests.test.ts';

		const service = 'tests/integration/redisStreams.integration.test.ts';

		const result = await runRelatedTests(
			[unit, service],
			{},
			async () => {
				throw new Error('unexpected fixture reset');
			},
			() => 2,
		);

		expect(result).toBe(2);

		await expect(
			runRelatedTests(
				[service],
				{},
				async (env) => env,
				() => {
					throw new Error('unexpected test run');
				},
			),
		).rejects.toThrow('reachable PostgreSQL test fixture');
	});

	test('a git failure or an unknown base throws instead of reporting no changes', () => {
		const answer =
			(failing: string): GitRunner =>
			(args) =>
				args[0] === failing
					? { exitCode: 128, stdout: '', stderr: 'fatal: bad revision' }
					: { exitCode: 0, stdout: '', stderr: '' };

		expect(() => changedFiles('origin/missing', answer('rev-parse'))).toThrow(
			'Unknown comparison base "origin/missing"',
		);
		expect(() => changedFiles('origin/main', answer('diff'))).toThrow(
			'git diff --name-only origin/main...HEAD failed (exit 128): fatal: bad revision',
		);
		expect(() => changedFiles('origin/main', answer('ls-files'))).toThrow('git ls-files');
		expect(changedFiles('origin/main', answer('none'))).toEqual([]);
	});
});
