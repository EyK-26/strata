import { pathToFileURL } from 'node:url';

import type { MigrationCommands } from '@getstrata/bootstrap/application';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';

import type { StrataAppConfig } from '../types.ts';

import { reportModelDrift } from './models.ts';

type Environment = Readonly<Record<string, string | undefined>>;

const MIGRATION_OPERATIONS = ['migrate', 'rollback', 'status', 'fresh'] as const;

/** The schema commands the CLI runs. */
type SchemaCommands = Pick<MigrationCommands, (typeof MIGRATION_OPERATIONS)[number]>;

/** The module strata.config.ts names in `application`: what `defineApp` returned. */
async function importApplication(app: StrataAppConfig): Promise<{ path: string; module: object }> {
	if (!app.application) {
		throw new Error(
			'No application entry found. Set application in strata.config.ts to the module that exports what defineApp returns.',
		);
	}

	return { path: app.application, module: await import(pathToFileURL(app.application).href) };
}

function isMigrationCommands(value: unknown): value is SchemaCommands {
	return (
		typeof value === 'object' &&
		value !== null &&
		MIGRATION_OPERATIONS.every((name) => typeof Reflect.get(value, name) === 'function')
	);
}

/** The schema commands `defineApp` derives from the application's migrations. */
export async function applicationMigrations(app: StrataAppConfig): Promise<SchemaCommands> {
	const { path, module } = await importApplication(app);

	const migrations: unknown = Reflect.get(module, 'migrations');

	if (!isMigrationCommands(migrations)) {
		throw new Error(`${path} must export migrations from defineApp, next to bootstrapApp.`);
	}

	return migrations;
}

/** The development seed entry: strata.config.ts `seed`, or src/db/seed.ts. */
export async function seedEntry(
	app: StrataAppConfig,
): Promise<(environment: Environment) => unknown> {
	const loaded: object | undefined = app.seed
		? await import(pathToFileURL(app.seed).href)
		: undefined;

	const seed: unknown = loaded && Reflect.get(loaded, 'seed');

	if (typeof seed !== 'function') {
		throw new Error(
			'--seed needs a seed entry that exports seed(): add src/db/seed.ts or set seed in strata.config.ts.',
		);
	}

	return (environment) => Reflect.apply(seed, undefined, [environment]);
}

const TEST_REFUSED =
	'--test is refused in a production or staging environment, which includes one where APP_ENV and NODE_ENV are unset. Set APP_ENV=local, development or test (in .env or the shell) and leave NODE_ENV unset, development or test.';

/**
 * The test databases that `bun test` reads through testEnvironment(): TEST_DATABASE_URL for the
 * runtime role, TEST_MIGRATION_DATABASE_URL for the owner and, with RLS,
 * TEST_OPERATIONS_DATABASE_URL.
 */
export async function testDatabaseEnvironment(input: Environment): Promise<Environment> {
	if (isProductionEnv(input)) {
		throw new Error(TEST_REFUSED);
	}

	const runtime = input.TEST_DATABASE_URL?.trim();

	const migration = input.TEST_MIGRATION_DATABASE_URL?.trim();

	if (!runtime || !migration) {
		throw new Error(
			'--test needs TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL (see .env.example).',
		);
	}

	const operations = input.TEST_OPERATIONS_DATABASE_URL?.trim();

	const { assertTestDatabaseTargets } = await import('@getstrata/bootstrap/testing');

	assertTestDatabaseTargets(input, runtime, migration, operations);

	return Object.freeze({
		...input,
		APP_ENV: 'test',
		NODE_ENV: 'test',
		DATABASE_URL: runtime,
		APP_DATABASE_URL: runtime,
		MIGRATION_DATABASE_URL: migration,
		OPERATIONS_DATABASE_URL: operations || undefined,
	});
}

/** The environment a schema command runs in: the process's, or with --test the TEST_* databases. */
async function schemaEnvironment(args: string[]): Promise<Environment> {
	return args.includes('--test')
		? testDatabaseEnvironment({ ...process.env })
		: Object.freeze({ ...process.env });
}

async function migrateCommand(app: StrataAppConfig, args: string[]): Promise<void> {
	const environment = await schemaEnvironment(args);

	const migrations = await applicationMigrations(app);

	if (args.includes('--pretend')) {
		if (args.includes('--seed')) {
			throw new Error('migrate --pretend cannot run with --seed.');
		}

		const rows = await migrations.status(environment);

		if (rows.some(({ status }) => status === 'changed')) {
			throw new Error(
				'Applied migrations have changed. Run migrate:status to see the affected files.',
			);
		}

		const pending = rows.filter(({ status }) => status === 'pending');

		console.log(
			pending.length ? pending.map(({ name }) => name).join('\n') : 'No pending migrations.',
		);

		return;
	}

	// A missing seed entry fails before any schema change.
	const seed = args.includes('--seed') ? await seedEntry(app) : undefined;

	const applied = await migrations.migrate(environment);

	await seed?.(environment);

	console.log(
		typeof applied === 'number'
			? applied === 0
				? 'No pending migrations.'
				: `Applied ${applied} migration(s).`
			: 'Migrations applied.',
	);
	await reportModelDrift(app, environment);
}

async function migrateFreshCommand(app: StrataAppConfig, args: string[]): Promise<void> {
	if (args.some((arg) => arg !== '--seed' && arg !== '--test')) {
		throw new Error('migrate:fresh supports only --seed and --test.');
	}

	// With --test, testDatabaseEnvironment judges the process environment.
	if (!args.includes('--test') && isProductionEnv(process.env)) {
		throw new Error('migrate:fresh is only available in development/test environments.');
	}

	const environment = await schemaEnvironment(args);

	const migrations = await applicationMigrations(app);

	const seed = args.includes('--seed') ? await seedEntry(app) : undefined;

	await migrations.fresh(environment);
	await seed?.(environment);
	console.log('Database reset and migrated.');
}

async function migrateStatusCommand(app: StrataAppConfig, args: string[]): Promise<void> {
	if (args.some((arg) => arg !== '--json' && arg !== '--check' && arg !== '--test')) {
		throw new Error('migrate:status supports --json, --check and --test.');
	}

	const environment = await schemaEnvironment(args);

	const rows = await (await applicationMigrations(app)).status(environment);

	if (args.includes('--json')) {
		console.log(JSON.stringify(rows));
	} else {
		console.log('Migrations:');

		for (const row of rows) {
			const batch = row.batch == null ? '' : ` (batch ${row.batch})`;

			console.log(`- [${row.status}] ${row.name}${batch}`);
		}
	}

	if (args.includes('--check') && rows.some(({ status }) => status !== 'up')) {
		throw new Error('Migration status is incomplete. Resolve the reported migration entries.');
	}
}

async function migrateRollbackCommand(app: StrataAppConfig, input: string[]): Promise<void> {
	const args = input.flatMap((arg) =>
		arg.startsWith('--step=') ? ['--step', arg.slice('--step='.length)] : [arg],
	);

	const stepIndex = args.indexOf('--step');

	const step = stepIndex < 0 ? undefined : Number(args[stepIndex + 1]);

	if (
		args.some(
			(arg, index) =>
				arg !== '--force' &&
				arg !== '--test' &&
				arg !== '--step' &&
				!(stepIndex >= 0 && index === stepIndex + 1),
		)
	) {
		throw new Error('migrate:rollback supports --force, --test and --step <count>.');
	}

	if (
		step !== undefined &&
		(!/^[1-9]\d*$/.test(args[stepIndex + 1] ?? '') || !Number.isSafeInteger(step))
	) {
		throw new RangeError('Rollback step must be a positive integer.');
	}

	const environment = await schemaEnvironment(args);

	const rolledBack = await (
		await applicationMigrations(app)
	).rollback(environment, { force: args.includes('--force'), step });

	console.log(
		rolledBack === 0
			? 'Nothing to roll back.'
			: step === undefined
				? 'Rolled back last migration batch.'
				: `Rolled back ${rolledBack} migration(s).`,
	);
}

export {
	importApplication,
	migrateCommand,
	migrateFreshCommand,
	migrateRollbackCommand,
	migrateStatusCommand,
};
