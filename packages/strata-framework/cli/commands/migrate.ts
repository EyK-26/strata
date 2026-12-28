import { pathToFileURL } from 'node:url';

import type { MigrationCommands } from '#bootstrap/application';
import { effectiveAppEnv, isProductionEnv } from '#core/runtime/appEnv';

import { UsageError } from '../commandArguments.ts';
import { loadApplication } from '../loadApplication.ts';
import { bootCommand } from '../projectCommands.ts';
import { printListing } from '../textTable.ts';
import type { CommandInput, StrataAppConfig } from '../types.ts';
import { withApplication } from '../withApplication.ts';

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

		await withApplication(
			() => bootCommand(app, environment),
			(application) =>
				application.seed((context) => Reflect.apply(seed, undefined, [context]), { workspaceId }),
		);
	};
}

const TEST_REFUSED =
	'--test is refused in a production or staging environment, which includes one where APP_ENV and NODE_ENV are unset. Set APP_ENV=local, development or test (in .env or the shell) and leave NODE_ENV unset, development or test.';

/**
 * The test databases that `bun test` reads through testEnvironment(): TEST_DATABASE_URL for the
 * runtime role, TEST_MIGRATION_DATABASE_URL for the owner and, with workspaces,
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

	const { assertTestDatabaseTargets } = await import('#bootstrap/testDatabase');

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

/** The environment a schema command runs in: its own, or with --test the TEST_* databases. */
async function schemaEnvironment({ options, environment }: CommandInput): Promise<Environment> {
	return options.test ? testDatabaseEnvironment(environment) : environment;
}

async function migrate(app: StrataAppConfig, input: CommandInput): Promise<void> {
	const environment = await schemaEnvironment(input);

	const migrations = await applicationMigrations(app);

	if (input.options.pretend) {
		if (input.options.seed) {
			throw new Error('migrate --pretend cannot run with --seed.');
		}

		const rows = await migrations.status(environment);

		const pending = rows.filter(({ status }) => status === 'pending');

		console.log(
			pending.length ? pending.map(({ name }) => name).join('\n') : 'No pending migrations.',
		);

		return;
	}

	// A missing seed entry fails before any schema change.
	const seed = input.options.seed ? await seedEntry(app) : undefined;

	const applied = await migrations.migrate(environment);

	await seed?.(environment);

	console.log(applied === 0 ? 'No pending migrations.' : `Applied ${applied} migration(s).`);
	await reportModelDrift(app, environment);
}

async function fresh(app: StrataAppConfig, input: CommandInput): Promise<void> {
	// With --test, testDatabaseEnvironment judges the environment.
	if (!input.options.test && isProductionEnv(input.environment)) {
		throw new Error('migrate:fresh is only available in development/test environments.');
	}

	const environment = await schemaEnvironment(input);

	const migrations = await applicationMigrations(app);

	const seed = input.options.seed ? await seedEntry(app) : undefined;

	await migrations.fresh(environment);
	await seed?.(environment);
	console.log('Database reset and migrated.');
}

async function status(app: StrataAppConfig, input: CommandInput): Promise<void> {
	const environment = await schemaEnvironment(input);

	const rows = await (await applicationMigrations(app)).status(environment);

	printListing(rows, {
		json: input.options.json === true,
		headers: ['status', 'name', 'batch'],
		cells: ({ status, name, batch }) => [status, name, String(batch ?? '-')],
		empty: 'No migrations.',
	});

	if (input.options.check && rows.some((row) => row.status !== 'up')) {
		throw new Error('Migration status is incomplete. Resolve the reported migration entries.');
	}
}

async function rollback(app: StrataAppConfig, input: CommandInput): Promise<void> {
	const force = input.options.force === true;

	// --test never needs confirmation: it is refused wherever this would ask for it.
	if (!force && !input.options.test && isProductionEnv(input.environment)) {
		throw new UsageError(
			`migrate:rollback changes the database schema in the ${effectiveAppEnv(input.environment)} environment; pass --force to confirm.`,
		);
	}

	const count = input.options.step;

	const step = count === undefined ? undefined : Number(count);

	if (step !== undefined && (!/^[1-9]\d*$/.test(String(count)) || !Number.isSafeInteger(step))) {
		throw new RangeError('Rollback step must be a positive integer.');
	}

	const environment = await schemaEnvironment(input);

	const rolledBack = await (
		await applicationMigrations(app)
	).rollback(environment, { force, step });

	console.log(
		rolledBack === 0
			? 'Nothing to roll back.'
			: step === undefined
				? 'Rolled back last migration batch.'
				: `Rolled back ${rolledBack} migration(s).`,
	);
}

export { fresh, migrate, rollback, status };
