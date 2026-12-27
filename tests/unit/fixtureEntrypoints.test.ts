import { describe, expect, test } from 'bun:test';

import type { FixtureDatabaseTarget } from '../../src/db/fixtureSchemaOwner';
import { fixtureConnection } from '../helpers/fixtureDatabase';
import { resetFixtureDatabase } from '../helpers/resetFixtureDatabase';
import { restoreEnvVar } from '../helpers/restoreEnv';

const root = new URL('../../', import.meta.url).pathname;

/** Nothing listens on port 1, so a regression shows as a connection attempt, never as a reset. */
const UNREACHABLE = 'postgres://postgres:secret@127.0.0.1:1';

const probe = () => {
	const calls = { count: 0, targets: [] as FixtureDatabaseTarget[] };

	return {
		calls,
		reachable: async (target: FixtureDatabaseTarget) => {
			calls.count++;
			calls.targets.push(target);

			return false;
		},
	};
};

describe('resetFixtureDatabase', () => {
	test('a caller that sets SKIP_FIXTURE_TEST_BOOTSTRAP=1 gets no probe and no reset', async () => {
		const { calls, reachable } = probe();

		expect(
			await resetFixtureDatabase(reachable, {
				SKIP_FIXTURE_TEST_BOOTSTRAP: '1',
				APP_ENV: 'production',
				DATABASE_URL: `${UNREACHABLE}/prod`,
			}),
		).toBe('skipped');
		expect(calls.count).toBe(0);
	});

	test('no DATABASE_URL means no probe', async () => {
		const { calls, reachable } = probe();

		expect(await resetFixtureDatabase(reachable, { APP_ENV: 'test', DATABASE_URL: ' ' })).toBe(
			'unset',
		);
		expect(calls.count).toBe(0);
	});

	test.each([
		['production', { APP_ENV: 'production', DATABASE_URL: `${UNREACHABLE}/strata_fixture_test` }],
		['a non-test database', { APP_ENV: 'test', DATABASE_URL: `${UNREACHABLE}/prod` }],
	])('%s is refused before the probe connects', async (_label, env) => {
		const { calls, reachable } = probe();

		await expect(resetFixtureDatabase(reachable, env)).rejects.toThrow();
		expect(calls.count).toBe(0);
	});

	test('an unreachable test database is reported, not reset', async () => {
		const { calls, reachable } = probe();

		expect(
			await resetFixtureDatabase(reachable, {
				APP_ENV: 'test',
				DATABASE_URL: `${UNREACHABLE}/strata_fixture_test`,
			}),
		).toBe('unreachable');
		expect(calls.count).toBe(1);
	});

	test('the probe gets the checked target, not the configured string', async () => {
		const { calls, reachable } = probe();

		await resetFixtureDatabase(reachable, {
			APP_ENV: 'test',
			DATABASE_URL: `${UNREACHABLE}/app%5Ftest?SSLMODE=disable`,
		});
		expect(calls.targets).toEqual([
			{ url: `${UNREACHABLE}/app_test?sslmode=disable`, database: 'app_test' },
		]);
	});
});

describe('the shared test connection', () => {
	test('uses the checked target, so PGPORT cannot pick another server than the reset', async () => {
		const previous = process.env.PGPORT;

		process.env.PGPORT = '1';
		try {
			const connection = fixtureConnection({
				APP_ENV: 'test',
				DATABASE_URL: 'postgres://postgres@127.0.0.1/app%5Ftest',
			});

			expect(connection.options.port).toBe(5432);
			expect(connection.options.database).toBe('app_test');
			await connection.close();
		} finally {
			restoreEnvVar('PGPORT', previous);
		}
	});

	test('pins a local non-password login instead of ambient PGUSER and PGPASSWORD', async () => {
		const previousUser = process.env.PGUSER;

		const previousPassword = process.env.PGPASSWORD;

		process.env.PGUSER = 'ambient_user';
		process.env.PGPASSWORD = 'ambient_password';
		try {
			const connection = fixtureConnection({
				APP_ENV: 'test',
				DATABASE_URL: 'postgres://fixture_user@127.0.0.1:1/app_test',
			});

			try {
				expect(connection.options.username).toBe('fixture_user');
				const password = connection.options.password;

				expect(typeof password).toBe('function');

				if (typeof password !== 'function') {
					throw new Error('Expected an explicit empty password provider.');
				}

				expect(await password()).toBe('');
			} finally {
				await connection.close();
			}
		} finally {
			restoreEnvVar('PGUSER', previousUser);
			restoreEnvVar('PGPASSWORD', previousPassword);
		}
	});

	test('is refused for a database the reset would refuse', () => {
		expect(() =>
			fixtureConnection({ APP_ENV: 'test', DATABASE_URL: 'postgres://h:5432/production' }),
		).toThrow('Refusing fixture database "production"');
	});
});

describe('fixture entrypoints run with a hostile environment', () => {
	const run = async (command: string[], env: Record<string, string>) => {
		const child = Bun.spawn(command, {
			cwd: root,
			env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
			stdout: 'pipe',
			stderr: 'pipe',
			// A regression would go on to run the suite; stop it instead of waiting.
			timeout: 30_000,
		});

		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);

		return { exitCode, output: stdout + stderr };
	};

	test('no package script replaces the caller APP_ENV for a fixture command', async () => {
		const { scripts } = (await Bun.file(`${root}package.json`).json()) as {
			scripts: Record<string, string>;
		};

		const fixture = Object.entries(scripts).filter(
			([, command]) =>
				command.includes('reset-test-fixture.ts') || command.includes('STRATA_SCHEMA=fixture'),
		);

		expect(fixture.map(([name]) => name).sort()).toEqual([
			'fixture:fresh',
			'integration',
			'test:related',
		]);

		for (const [name, command] of fixture) {
			expect({
				name,
				replaces: /(?:^|[\s'"])APP_ENV=(?!\$\{APP_ENV:-test\}\s)/.test(command),
			}).toEqual({ name, replaces: false });
		}
	});

	test.each(['integration', 'test:related', 'fixture:fresh'])(
		'`bun run %s` keeps a caller APP_ENV=production and refuses',
		async (script) => {
			const { exitCode, output } = await run([process.execPath, 'run', script], {
				APP_ENV: 'production',
				DATABASE_URL: `${UNREACHABLE}/strata_fixture_test`,
			});

			expect(output).toContain('Framework fixture commands are disabled');
			expect(exitCode).not.toBe(0);
		},
		60_000,
	);

	test('`bun run fixture:fresh` refuses a database whose name is not a test name', async () => {
		const { exitCode, output } = await run([process.execPath, 'run', 'fixture:fresh'], {
			APP_ENV: 'test',
			DATABASE_URL: `${UNREACHABLE}/production`,
		});

		expect(output).toContain('Refusing fixture database "production"');
		expect(exitCode).not.toBe(0);
	}, 60_000);

	describe('with the fixture bootstrap skipped and an application database URL', () => {
		const env = {
			APP_ENV: 'test',
			SKIP_FIXTURE_TEST_BOOTSTRAP: '1',
			DATABASE_URL: `${UNREACHABLE}/app`,
		};

		test('a test that needs no database runs', async () => {
			const { exitCode, output } = await run(
				[process.execPath, 'test', './tests/fixtures/databaseIndependentTest.ts'],
				env,
			);

			expect(output).not.toContain('Refusing fixture database');
			expect(output).toContain(' 1 pass');
			expect(exitCode).toBe(0);
		});

		test('a test that asks for the database is refused', async () => {
			const { exitCode, output } = await run(
				[process.execPath, 'test', './tests/fixtures/databaseDependentTest.ts'],
				env,
			);

			expect(output).toContain('Refusing fixture database "app"');
			expect(exitCode).not.toBe(0);
		});
	});

	test.each([
		['no DATABASE_URL', { DATABASE_URL: '' }, 'DATABASE_URL is not set', 1],
		[
			'an unreachable database',
			{ DATABASE_URL: `${UNREACHABLE}/strata_fixture_test` },
			'Fixture database unreachable',
			1,
		],
		['a skipped bootstrap', { SKIP_FIXTURE_TEST_BOOTSTRAP: '1' }, 'reset skipped', 0],
	])(
		'the reset script stops a run only when it has no database: %s',
		async (_label, env, message, expected) => {
			const { exitCode, output } = await run([process.execPath, 'scripts/reset-test-fixture.ts'], {
				APP_ENV: 'test',
				...env,
			});

			expect(output).toContain(message);
			expect(exitCode).toBe(expected);
		},
		60_000,
	);

	test('the reset script judges the database name, not a test segment elsewhere in the URL', async () => {
		const { exitCode, output } = await run([process.execPath, 'scripts/reset-test-fixture.ts'], {
			APP_ENV: 'test',
			DATABASE_URL: 'postgres://test:secret@127.0.0.1:1/production?options=/test',
		});

		expect(output).toContain('Refusing fixture database "production"');
		expect(exitCode).not.toBe(0);
	});
});
