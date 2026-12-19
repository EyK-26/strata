import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCli } from '@getstrata/cli';

import {
	migrateCommand,
	testDatabaseEnvironment,
} from '../../../packages/strata-cli/src/commands/migrate.ts';
import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	renderMigrateTs,
	renderRollbackTs,
} from '../../../packages/strata-starter/src/renderMigrations.ts';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

import { captureConsole } from './helpers';

const APP_ENV_MODULE = join(import.meta.dir, '../../../src/core/runtime/appEnv.ts');

/** The rendered rollback with every import bound to a recording fixture. */
async function renderRecordingRollback(root: string): Promise<string> {
	const path = join(root, 'rollback.ts');

	await writeFile(
		join(root, 'fixture.ts'),
		`
export { effectiveAppEnv, isProductionEnv } from ${JSON.stringify(APP_ENV_MODULE)};
export function databaseEnvironment(input) { return input; }
export async function ensureAppDatabase() { console.log("ensured"); }
export async function loadStarterMigrations() { return []; }
export async function withMigrationDatabase(work) { return work({}); }
export async function rollbackDatabase() { console.log("rolled back"); return 1; }
`,
	);
	await writeFile(path, renderRollbackTs().replaceAll(/from "[^"]+"/g, 'from "./fixture.ts"'));

	return path;
}

for (const [result, summary] of [
	['0', 'No pending migrations.'],
	['2', 'Applied 2 migration(s).'],
	['undefined', 'Migrations applied.'],
] as const) {
	test(`migration entry return ${result} produces an accurate summary after cleanup`, async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-migrate-output-'));

		const output = captureConsole();

		try {
			const path = join(root, 'migrate.ts');

			const progress =
				result === '2'
					? 'console.log("Migrating 0001_first...");console.log("Migrating 0002_second...");'
					: '';

			await writeFile(
				path,
				`
export function migrate(){
  ${progress}
  return ${result};
}
export function seed(){console.log("seeded");}
export function close(){console.log("closed");}
`,
			);
			await migrateCommand({ root, migrate: path }, ['--seed']);
			expect(output.logs).toEqual([
				...(result === '2' ? ['Migrating 0001_first...', 'Migrating 0002_second...'] : []),
				'seeded',
				'closed',
				summary,
			]);
		} finally {
			output.restore();
			await rm(root, { recursive: true, force: true });
		}
	});
}

test('migration failure names attempted work, closes the entry and reports no success', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-migrate-error-'));

	const output = captureConsole();

	try {
		const path = join(root, 'migrate.ts');

		await writeFile(
			path,
			`
export function migrate(){
  console.log("Migrating 0001_broken...");
  throw new Error("migration failed");
}
export function close(){console.log("closed");}
`,
		);
		await expect(migrateCommand({ root, migrate: path }, [])).rejects.toThrow('migration failed');
		expect(output.logs).toEqual(['Migrating 0001_broken...', 'closed']);
	} finally {
		output.restore();
		await rm(root, { recursive: true, force: true });
	}
});

test('generated migrations connect native progress and return the applied count', () => {
	const plan = compileStarterFeatures(fixtureLayers(parseFixtureArgs(['--frontend=api', '--yes'])));

	const source = renderMigrateTs(plan);

	expect(source).toContain('return withMigrationDatabase(async (db) => {');
	expect(source).toContain('return migrateDatabase(db, await loadStarterMigrations(), {');
	expect(source).toMatch(/onMigration: \(name\) => console\.log\(`Migrating \$\{name\}\.\.\.`\)/);
	expect(source).toContain('const applied = await migrate();');
	expect(source).toContain('No pending migrations.');
	expect(source).not.toContain('Database migrated.');
});

test('generated rollback logs the completed steps if a later migration fails', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-rollback-output-'));

	const output = captureConsole();

	try {
		const path = join(root, 'rollback.ts');

		await writeFile(
			join(root, 'fixture.ts'),
			`
export { effectiveAppEnv, isProductionEnv } from ${JSON.stringify(APP_ENV_MODULE)};
export function databaseEnvironment(input) { return input; }
export async function ensureAppDatabase() {}
export async function loadStarterMigrations() { return []; }
export async function withMigrationDatabase(work) { return work({}); }
export async function rollbackDatabase(db, definitions, { onMigration, onRolledBack }) {
	onMigration('0002_completed');
	onRolledBack?.('0002_completed');
	onMigration('0001_failed');
	throw new Error('forced down failure');
}
`,
		);
		await writeFile(path, renderRollbackTs().replaceAll(/from "[^"]+"/g, 'from "./fixture.ts"'));
		const { rollback } = await import(path);

		await expect(rollback({ APP_ENV: 'test' })).rejects.toThrow('forced down failure');
		expect(output.logs).toEqual([
			'Rolling back 0002_completed...',
			'Rolled back 0002_completed.',
			'Rolling back 0001_failed...',
		]);
	} finally {
		output.restore();
		await rm(root, { force: true, recursive: true });
	}
});

test('a generated rollback refuses production and staging without force, in the environment it is given', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-rollback-guard-'));

	const output = captureConsole();

	const previousAppEnv = process.env.APP_ENV;

	try {
		const { rollback } = await import(await renderRecordingRollback(root));

		// The live process says local; the given environment decides.
		process.env.APP_ENV = 'local';
		for (const [environment, name] of [
			[{ APP_ENV: 'production' }, 'production'],
			[{ APP_ENV: 'staging' }, 'staging'],
			[{ APP_ENV: 'prod' }, 'prod'],
			[{}, 'production'],
		] as const) {
			await expect(rollback(environment), name).rejects.toThrow(
				`Rollback changes the database schema in the ${name} environment; pass --force to confirm.`,
			);
			await expect(rollback(environment, { force: false })).rejects.toThrow('pass --force');
		}

		expect(output.logs).toEqual([]);
		await rollback({ APP_ENV: 'production' }, { force: true });
		expect(output.logs).toEqual(['ensured', 'rolled back', 'Rolled back last migration batch.']);

		// The live process says production; a local snapshot still runs without force.
		process.env.APP_ENV = 'production';
		for (const name of ['local', 'test', 'development']) {
			output.logs.length = 0;
			await rollback({ APP_ENV: name });
			expect(output.logs, name).toEqual([
				'ensured',
				'rolled back',
				'Rolled back last migration batch.',
			]);
		}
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

test('running the generated rollback directly applies the same --force rule', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-rollback-direct-'));

	try {
		const path = await renderRecordingRollback(root);

		const run = (appEnv: string | undefined, ...args: string[]) => {
			// bun test sets NODE_ENV=test, which would make an unset APP_ENV non-production.
			const env: Record<string, string | undefined> = { ...process.env, APP_ENV: appEnv };

			delete env.NODE_ENV;

			if (appEnv === undefined) {
				delete env.APP_ENV;
			}

			const result = Bun.spawnSync([process.execPath, path, ...args], {
				cwd: root,
				env,
				stdout: 'pipe',
				stderr: 'pipe',
			});

			return {
				exitCode: result.exitCode,
				stdout: result.stdout.toString(),
				stderr: result.stderr.toString(),
			};
		};

		for (const appEnv of ['production', 'staging', undefined]) {
			const refused = run(appEnv);

			expect(refused.exitCode, String(appEnv)).not.toBe(0);
			expect(refused.stderr).toContain(
				`Rollback changes the database schema in the ${appEnv ?? 'production'} environment; pass --force to confirm.`,
			);
			expect(refused.stdout).not.toContain('rolled back');

			const forced = run(appEnv, '--force');

			expect(forced.exitCode, `${appEnv} --force`).toBe(0);
			expect(forced.stdout).toContain('Rolled back last migration batch.');
		}

		for (const appEnv of ['local', 'test', 'development']) {
			const local = run(appEnv);

			expect(local.exitCode, appEnv).toBe(0);
			expect(local.stdout).toContain('Rolled back last migration batch.');
		}

		const unknown = run('local', '--forced');

		expect(unknown.exitCode).not.toBe(0);
		expect(unknown.stderr).toContain('rollback.ts takes no arguments other than --force.');
		expect(unknown.stdout).not.toContain('rolled back');
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

test('migrate:rollback hands its validated environment and --force to the rollback entry', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-rollback-cli-'));

	const output = captureConsole();

	const previousAppEnv = process.env.APP_ENV;

	try {
		await writeFile(
			join(root, 'strata.config.ts'),
			`export default { rollback: './rollback.ts', migrateStatus: './status.ts' };`,
		);
		await writeFile(
			join(root, 'rollback.ts'),
			'export function rollback(environment, options) { console.log(JSON.stringify({ appEnv: environment?.APP_ENV ?? null, frozen: Object.isFrozen(environment), options: options ?? null })); }',
		);
		await writeFile(
			join(root, 'status.ts'),
			'export function status(environment) { console.log(JSON.stringify({ status: environment?.APP_ENV ?? null })); }',
		);

		const run = (...argv: string[]) =>
			runCli({ cwd: root, exitProcess: false, commands: {}, argv });

		process.env.APP_ENV = 'production';
		expect(await run('migrate:rollback', '--force')).toBe(0);
		expect(JSON.parse(output.logs.at(-1) ?? '')).toEqual({
			appEnv: 'production',
			frozen: true,
			options: { force: true },
		});

		process.env.APP_ENV = 'local';
		expect(await run('migrate:rollback')).toBe(0);
		expect(JSON.parse(output.logs.at(-1) ?? '')).toEqual({
			appEnv: 'local',
			frozen: true,
			options: { force: false },
		});
		expect(await run('migrate:status')).toBe(0);
		expect(JSON.parse(output.logs.at(-1) ?? '')).toEqual({ status: 'local' });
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

test('migrate --test points every connection at the test databases', () => {
	const environment = testDatabaseEnvironment({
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
		testDatabaseEnvironment({
			TEST_DATABASE_URL: 'postgres://app@localhost/shop_test',
			TEST_MIGRATION_DATABASE_URL: 'postgres://owner@localhost/shop_test',
			TEST_OPERATIONS_DATABASE_URL: 'postgres://ops@localhost/shop_test',
		}).OPERATIONS_DATABASE_URL,
	).toBe('postgres://ops@localhost/shop_test');
});

test('migrate --test refuses to fall back to the development databases', () => {
	for (const missing of ['TEST_DATABASE_URL', 'TEST_MIGRATION_DATABASE_URL']) {
		const input: Record<string, string> = {
			DATABASE_URL: 'postgres://app@localhost/shop',
			MIGRATION_DATABASE_URL: 'postgres://owner@localhost/shop',
			TEST_DATABASE_URL: 'postgres://app@localhost/shop_test',
			TEST_MIGRATION_DATABASE_URL: 'postgres://owner@localhost/shop_test',
		};

		input[missing] = ' ';
		expect(() => testDatabaseEnvironment(input)).toThrow(
			'migrate --test needs TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL',
		);
	}
});

test('migrate --test hands the test databases to the migration entry', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-migrate-test-'));

	const output = captureConsole();

	const previous = {
		TEST_DATABASE_URL: process.env.TEST_DATABASE_URL,
		TEST_MIGRATION_DATABASE_URL: process.env.TEST_MIGRATION_DATABASE_URL,
	};

	try {
		const path = join(root, 'migrate.ts');

		await writeFile(
			path,
			`
export function migrate(environment){
  console.log(environment.APP_ENV + " " + environment.MIGRATION_DATABASE_URL);
  return 0;
}
`,
		);
		process.env.TEST_DATABASE_URL = 'postgres://app@localhost/shop_test';
		process.env.TEST_MIGRATION_DATABASE_URL = 'postgres://owner@localhost/shop_test';
		await migrateCommand({ root, migrate: path }, ['--test']);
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
