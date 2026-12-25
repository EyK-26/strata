import { pathToFileURL } from 'node:url';

import type { MigrationCommands } from '@getstrata/bootstrap/application';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';

import { withCommandCleanup } from '../commandCleanup.ts';
import { loadApplication } from '../loadApplication.ts';
import type { StrataAppConfig } from '../types.ts';

import { reportModelDrift } from './models.ts';

type Environment = Readonly<Record<string, string | undefined>>;

/** The schema commands the CLI runs. */
type SchemaCommands = Pick<MigrationCommands, 'migrate' | 'rollback' | 'status' | 'fresh'>;

/** The schema commands the framework derives from the application's migrations. */
export async function applicationMigrations(app: StrataAppConfig): Promise<SchemaCommands> {
	return (await loadApplication(app)).migrations;
}

/**
 * A development seed: the default export of src/db/seed.ts, or of the named seeder given, run
 * in a command boot of the application. A missing one is refused here, before the caller
 * changes any schema.
 */
export async function seedEntry(
	app: StrataAppConfig,
	file = app.seed,
): Promise<(environment: Environment, workspaceId?: number) => Promise<void>> {
	const loaded: object | undefined = file ? await import(pathToFileURL(file).href) : undefined;

	const seed: unknown = loaded && Reflect.get(loaded, 'default');

	if (typeof seed !== 'function') {
		const named = file === app.seed ? 'src/db/seed.ts' : file;

		throw new Error(`Seeding needs ${named} with a default export that takes the seed context.`);
	}

	return async (environment, workspaceId) => {
		if (isProductionEnv(environment)) {
			throw new Error('Demo seeding is disabled in production and staging.');
		}

		const application = await (await loadApplication(app)).boot({ mode: 'command', environment });

		await withCommandCleanup(
			() =>
				application.seed((context) => Reflect.apply(seed, undefined, [context]), { workspaceId }),
			() => application.context.dispose(),
		);
	};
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

	const { assertTestDatabaseTargets } = await import('@getstrata/bootstrap/testDatabase');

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

export { migrateCommand, migrateFreshCommand, migrateRollbackCommand, migrateStatusCommand };
