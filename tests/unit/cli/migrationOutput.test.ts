import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCli } from '@getstrata/cli';

import {
	migrateCommand,
	testDatabaseEnvironment,
} from '../../../packages/strata-cli/src/commands/migrate.ts';

import { captureConsole } from './helpers';

/** An application module whose migrations come from `body`, an object literal's members. */
async function writeApplication(root: string, body: string): Promise<string> {
	const path = join(root, 'createApp.ts');

	await writeFile(
		path,
		`export const migrations = {
  async rollback() { return 0; },
  async status() { return []; },
  async fresh() {},
  ${body}
};
`,
	);

	return path;
}

for (const [result, summary] of [
	['0', 'No pending migrations.'],
	['2', 'Applied 2 migration(s).'],
	['undefined', 'Migrations applied.'],
] as const) {
	test(`migrations returning ${result} produce an accurate summary after the seed`, async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-migrate-output-'));

		const output = captureConsole();

		try {
			const progress =
				result === '2'
					? 'console.log("Migrating 0001_first...");console.log("Migrating 0002_second...");'
					: '';

			const application = await writeApplication(
				root,
				`async migrate() { ${progress} return ${result}; },`,
			);

			const seed = join(root, 'seed.ts');

			await writeFile(seed, 'export function seed(){console.log("seeded");}');
			await migrateCommand({ root, application, seed }, ['--seed']);
			expect(output.logs).toEqual([
				...(result === '2' ? ['Migrating 0001_first...', 'Migrating 0002_second...'] : []),
				'seeded',
				summary,
			]);
		} finally {
			output.restore();
			await rm(root, { recursive: true, force: true });
		}
	});
}

test('migration failure names attempted work, seeds nothing and reports no success', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-migrate-error-'));

	const output = captureConsole();

	try {
		const application = await writeApplication(
			root,
			'async migrate() { console.log("Migrating 0001_broken..."); throw new Error("migration failed"); },',
		);

		const seed = join(root, 'seed.ts');

		await writeFile(seed, 'export function seed(){console.log("seeded");}');
		await expect(migrateCommand({ root, application, seed }, ['--seed'])).rejects.toThrow(
			'migration failed',
		);
		expect(output.logs).toEqual(['Migrating 0001_broken...']);
	} finally {
		output.restore();
		await rm(root, { recursive: true, force: true });
	}
});

test('migrate:rollback and migrate:status hand their validated environment to the migrations', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-rollback-cli-'));

	const output = captureConsole();

	const previousAppEnv = process.env.APP_ENV;

	try {
		await writeFile(
			join(root, 'strata.config.ts'),
			`export default { application: './createApp.ts' };`,
		);
		await writeFile(
			join(root, 'createApp.ts'),
			`export const migrations = {
  async migrate() {},
  async fresh() {},
  async rollback(environment, options) {
    console.log(JSON.stringify({ appEnv: environment?.APP_ENV ?? null, frozen: Object.isFrozen(environment), options: options ?? null }));
    return environment.APP_ENV === 'local' ? 0 : 1;
  },
  async status(environment) {
    console.log(JSON.stringify({ status: environment?.APP_ENV ?? null }));
    return [{ name: '0001_first', status: 'up', batch: 1 }, { name: '0002_second', status: 'pending', batch: null }];
  },
};`,
		);

		const run = (...argv: string[]) =>
			runCli({ cwd: root, exitProcess: false, commands: {}, argv });

		process.env.APP_ENV = 'production';
		expect(await run('migrate:rollback')).toBe(1);
		expect(output.logs).toEqual([]);
		expect(await run('migrate:rollback', '--force')).toBe(0);
		expect(JSON.parse(output.logs.at(-2) ?? '')).toEqual({
			appEnv: 'production',
			frozen: true,
			options: { force: true },
		});
		expect(output.logs.at(-1)).toBe('Rolled back last migration batch.');

		process.env.APP_ENV = 'local';
		expect(await run('migrate:rollback')).toBe(0);
		expect(JSON.parse(output.logs.at(-2) ?? '')).toEqual({
			appEnv: 'local',
			frozen: true,
			options: { force: false },
		});
		expect(output.logs.at(-1)).toBe('Nothing to roll back.');
		output.logs.length = 0;
		expect(await run('migrate:status')).toBe(0);
		expect(output.logs).toEqual([
			JSON.stringify({ status: 'local' }),
			'Migrations:',
			'- [up] 0001_first (batch 1)',
			'- [pending] 0002_second',
		]);
	} finally {
		if (previousAppEnv === undefined) {
			delete process.env.APP_ENV;
		} else {
			process.env.APP_ENV = previousAppEnv;
		}

		output.restore();
		await rm(root, { force: true, recursive: true });
	}
});

test('a failing command points at --verbose when its error has a cause', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-verbose-hint-'));

	const output = captureConsole();

	try {
		const cause = new Error('PostgresError: private server detail');

		const run = (...argv: string[]) =>
			runCli({
				cwd: root,
				exitProcess: false,
				argv,
				allowBuiltinOverrides: true,
				commands: {
					caused: async () => async () => {
						throw new Error('Migration 0001_x failed during up.', { cause });
					},
					plain: async () => async () => {
						throw new Error('Plain failure.');
					},
				},
			});

		expect(await run('caused')).toBe(1);
		expect(output.errors.at(-1)).toBe(
			'Migration 0001_x failed during up.\nRun the command again with --verbose to print the underlying error.',
		);
		expect(await run('plain')).toBe(1);
		expect(output.errors.at(-1)).toBe('Plain failure.');
		expect(await run('caused', '--verbose')).toBe(1);
		expect(output.errors.at(-1)).not.toContain('Run the command again');
		expect(await run('help')).toBe(0);
		expect(output.logs.at(-1)).toContain('Add --verbose to any command');
		expect(await run('caused', '--help')).toBe(0);
		expect(output.logs.at(-1)).toContain('Add --verbose to any command');
	} finally {
		output.restore();
		await rm(root, { force: true, recursive: true });
	}
});

test('migrate --test points every connection at the test databases', async () => {
	const environment = await testDatabaseEnvironment({
		APP_ENV: 'local',
		DATABASE_URL: 'postgres://app@localhost/shop',
		MIGRATION_DATABASE_URL: 'postgres://owner@localhost/shop',
		OPERATIONS_DATABASE_URL: 'postgres://ops@localhost/shop',
		TEST_DATABASE_URL: ' postgres://app@localhost/shop_test ',
		TEST_MIGRATION_DATABASE_URL: 'postgres://owner@localhost/shop_test',
	});

	expect(environment).toMatchObject({
		APP_ENV: 'test',
		NODE_ENV: 'test',
		DATABASE_URL: 'postgres://app@localhost/shop_test',
		APP_DATABASE_URL: 'postgres://app@localhost/shop_test',
		MIGRATION_DATABASE_URL: 'postgres://owner@localhost/shop_test',
		OPERATIONS_DATABASE_URL: undefined,
	});
	expect(Object.isFrozen(environment)).toBe(true);
	expect(
		(
			await testDatabaseEnvironment({
				TEST_DATABASE_URL: 'postgres://app@localhost/shop_test',
				TEST_MIGRATION_DATABASE_URL: 'postgres://owner@localhost/shop_test',
				TEST_OPERATIONS_DATABASE_URL: 'postgres://ops@localhost/shop_test',
			})
		).OPERATIONS_DATABASE_URL,
	).toBe('postgres://ops@localhost/shop_test');
});

test('migrate --test refuses to fall back to the development databases', async () => {
	for (const missing of ['TEST_DATABASE_URL', 'TEST_MIGRATION_DATABASE_URL']) {
		const input: Record<string, string> = {
			DATABASE_URL: 'postgres://app@localhost/shop',
			MIGRATION_DATABASE_URL: 'postgres://owner@localhost/shop',
			TEST_DATABASE_URL: 'postgres://app@localhost/shop_test',
			TEST_MIGRATION_DATABASE_URL: 'postgres://owner@localhost/shop_test',
		};

		input[missing] = ' ';
		await expect(testDatabaseEnvironment(input)).rejects.toThrow(
			'migrate --test needs TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL',
		);
	}
});

test('migrate --test hands the test databases to the migrations', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-migrate-test-'));

	const output = captureConsole();

	const previous = {
		TEST_DATABASE_URL: process.env.TEST_DATABASE_URL,
		TEST_MIGRATION_DATABASE_URL: process.env.TEST_MIGRATION_DATABASE_URL,
	};

	try {
		const application = await writeApplication(
			root,
			'async migrate(environment) { console.log(environment.APP_ENV + " " + environment.MIGRATION_DATABASE_URL); return 0; },',
		);

		process.env.TEST_DATABASE_URL = 'postgres://app@localhost/shop_test';
		process.env.TEST_MIGRATION_DATABASE_URL = 'postgres://owner@localhost/shop_test';
		await migrateCommand({ root, application }, ['--test']);
		expect(output.logs).toEqual([
			'test postgres://owner@localhost/shop_test',
			'No pending migrations.',
		]);
	} finally {
		output.restore();

		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}

		await rm(root, { recursive: true, force: true });
	}
});

test('migrate --test rejects a live alias or a different migration target', async () => {
	const urls = {
		TEST_DATABASE_URL: 'postgres://test@localhost/shop_test',
		TEST_MIGRATION_DATABASE_URL: 'postgres://owner@localhost/shop_test',
	};

	await expect(
		testDatabaseEnvironment({ ...urls, APP_DATABASE_URL: 'postgres://app@localhost/shop_test' }),
	).rejects.toThrow('separate from APP_DATABASE_URL');
	await expect(
		testDatabaseEnvironment({
			...urls,
			TEST_MIGRATION_DATABASE_URL: 'postgres://owner@localhost/shop',
		}),
	).rejects.toThrow('same test database');
});

test('pretend inspects migration history without applying migrations or loading the seed', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-migrate-pretend-'));

	const output = captureConsole();

	try {
		const application = join(root, 'createApp.ts');

		const seed = join(root, 'seed.ts');

		await writeFile(seed, 'throw new Error("seed must not load in pretend mode");');
		await writeFile(
			application,
			`
let calls = 0;
export const migrations = {
	async migrate() { throw new Error("pretend must not change the schema"); },
	async rollback() {},
	async fresh() {},
	async status(environment) {
		if (!Object.isFrozen(environment)) throw new Error("expected an immutable environment");
		return [
			[{ name: 'first', status: 'up' }, { name: 'second', status: 'pending' }, { name: 'third', status: 'pending' }],
			[{ name: 'first', status: 'up' }],
			[{ name: 'first', status: 'changed' }],
		][calls++];
	},
};
export { calls };
`,
		);
		const app = { root, application, seed };

		await expect(migrateCommand(app, ['--pretend', '--seed'])).rejects.toThrow(
			'migrate --pretend cannot run with --seed.',
		);

		const migrations = await import(application);

		expect(migrations.calls).toBe(0);
		await migrateCommand(app, ['--pretend']);
		await migrateCommand(app, ['--pretend']);
		await expect(migrateCommand(app, ['--pretend'])).rejects.toThrow(
			'Applied migrations have changed. Run migrate:status to see the affected files.',
		);
		expect(migrations.calls).toBe(3);
		expect(output.logs).toEqual(['second\nthird', 'No pending migrations.']);
	} finally {
		output.restore();
		await rm(root, { force: true, recursive: true });
	}
});

test('missing application and invalid seed entries refuse before schema changes', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-migrate-missing-entry-'));

	try {
		await expect(migrateCommand({ root }, [])).rejects.toThrow(
			'No application entry found. Set application in strata.config.ts',
		);

		const application = await writeApplication(
			root,
			'async migrate() { throw new Error("schema must not change"); },',
		);

		const seed = join(root, 'seed.ts');

		await writeFile(seed, 'export const seed = "not callable";');
		for (const app of [
			{ root, application },
			{ root, application, seed },
		]) {
			await expect(migrateCommand(app, ['--seed'])).rejects.toThrow(
				'--seed needs a seed entry that exports seed(): add src/db/seed.ts or set seed in strata.config.ts.',
			);
		}
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

test('schema commands preserve status and rollback operands and refuse unsafe requests', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-schema-commands-'));

	const output = captureConsole();

	const previous = process.env.APP_ENV;

	try {
		await writeFile(join(root, 'strata.config.ts'), 'export default { application: "./app.ts" };');
		await writeFile(
			join(root, 'app.ts'),
			`const calls = [];
let rows = [{ name: 'first', status: 'changed', batch: 1 }];
export function resolveHistory() { rows[0].status = 'up'; }
export { calls };
export const migrations = {
	async migrate() { throw new Error("unexpected migration"); },
	async fresh() { throw new Error("production schema must not be reset"); },
	async status() { return rows; },
	async rollback(environment, options) {
		calls.push({ appEnv: environment.APP_ENV, frozen: Object.isFrozen(environment), options });
		return 2;
	},
};`,
		);
		const run = (...argv: string[]) => runCli({ cwd: root, exitProcess: false, argv });

		process.env.APP_ENV = 'production';
		expect(await run('migrate:fresh')).toBe(1);
		expect(output.errors.at(-1)).toBe(
			'migrate:fresh is only available in development/test environments.',
		);

		for (const value of ['0', '1.5', '9007199254740992']) {
			expect(await run('migrate:rollback', '--force', '--step', value)).toBe(1);
			expect(output.errors.at(-1)).toBe('Rollback step must be a positive integer.');
		}

		const { calls, resolveHistory } = await import(join(root, 'app.ts'));

		expect(calls).toEqual([]);
		expect(output.logs).toEqual([]);
		expect(await run('migrate:status', '--json', '--check')).toBe(1);
		expect(output.errors.at(-1)).toBe(
			'Migration status is incomplete. Resolve the reported migration entries.',
		);
		expect(output.logs.at(-1)).toBe('[{"name":"first","status":"changed","batch":1}]');
		resolveHistory();
		expect(await run('migrate:status', '--json', '--check')).toBe(0);
		expect(output.logs.at(-1)).toBe('[{"name":"first","status":"up","batch":1}]');

		expect(await run('migrate:rollback', '--force', '--step', '2')).toBe(0);
		expect(calls).toEqual([
			{ appEnv: 'production', frozen: true, options: { force: true, step: 2 } },
		]);
		expect(output.logs.at(-1)).toBe('Rolled back 2 migration(s).');
	} finally {
		if (previous === undefined) {
			delete process.env.APP_ENV;
		} else {
			process.env.APP_ENV = previous;
		}

		output.restore();
		await rm(root, { force: true, recursive: true });
	}
});
