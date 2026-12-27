import {
	freshDatabase,
	getMigrationStatus,
	loadMigrationsFromDirectory,
	rollbackDatabase,
	runPendingMigrations,
} from '#core/database/migrations/runner';
import type {
	Migration,
	MigrationDatabase,
	MigrationStatus,
} from '#core/database/migrations/types';
import type { DatabaseConnectionOptions } from '#core/database/session';
import { effectiveAppEnv, isProductionEnv } from '#core/runtime/appEnv';
import {
	type PostgresRuntimeGrants,
	postgresTenantSchemaProblemsSql,
	postgresUrlUsername,
} from '#core/tenant/enableTenantRls';

import { LOCAL_WORKSPACE_SLUG } from './auth/accountSchema';
import { assertAccountSchemaMatches } from './auth/accountSchemaCheck';
import { assertNoPlaceholderSecrets } from './credentialPlaceholders';
import {
	resolveDatabaseOptions,
	withMigrationDatabase,
	withMigrationStatusDatabase,
} from './databaseCommands';
import { sharedPostgresRelations, tenantSchemaFailure } from './databaseProvisioning';
import { resolveOperationsDatabase } from './operationsDatabase';
import {
	assertRuntimeConnection,
	provisionEnvironmentDatabase,
	suppliedEnvironment,
} from './resolvedDatabase';
import { assertTestMigrationLogin, selectedTestDatabase } from './testDatabase';

type Environment = Readonly<Record<string, string | undefined>>;

interface MigrationCommandOptions {
	/** Absolute path of the directory whose files are the application's migrations. */
	readonly directory: string;
	readonly tenancy: 'none' | 'rls';
	/** The auth configuration selects SCIM, whose tables the migrations have to write. */
	readonly scim?: boolean;
	/** RLS: the runtime role's privileges on the application's own tables. */
	readonly runtimeGrants?: PostgresRuntimeGrants;
}

export interface MigrationReport {
	/** Receives one line per migration as it runs; console.log when omitted. */
	readonly log?: (line: string) => void;
	/** False for a migration login that may not manage roles: they exist already. */
	readonly provision?: boolean;
}

interface MigrationCommands {
	/** Provision the roles, then apply pending migrations; returns how many ran. */
	migrate(environment: Environment, report?: MigrationReport): Promise<number>;
	/**
	 * Roll back the latest batch or the specified number of migrations in reverse application
	 * order. Outside local, development and test environments it runs only with `force`.
	 */
	rollback(
		environment: Environment,
		options?: MigrationReport & { readonly force?: boolean; readonly step?: number },
	): Promise<number>;
	/** Applied, pending and missing migrations, without granting runtime privileges. */
	status(environment: Environment): Promise<MigrationStatus[]>;
	/** Development and test only: replace the public schema and apply the current migration inventory. */
	fresh(environment: Environment, report?: MigrationReport): Promise<void>;
	/**
	 * Run one operation on the migration connection, as a migration would run, then grant the
	 * runtime role its privileges. For schema work outside a migration file, such as tests.
	 */
	withDatabase<T>(
		environment: Environment,
		operation: (db: MigrationDatabase) => Promise<T>,
	): Promise<T>;
}

/**
 * The schema commands of one application: each resolves the database the way the application
 * does, owns one migration connection and closes it. Boot can reuse its resolved configuration.
 */
function composeMigrationCommands(options: MigrationCommandOptions) {
	const { directory, tenancy, runtimeGrants } = options;

	/** A blank variable is an unset one. */
	function resolveEnvironment(input: Environment): Environment {
		return Object.freeze({ ...suppliedEnvironment(input), TENANCY_DRIVER: tenancy });
	}

	function resolvedConnection(
		environment: Environment,
		connection = resolveDatabaseOptions(environment),
	): DatabaseConnectionOptions {
		const testUrl = selectedTestDatabase(environment);

		if (testUrl) {
			assertTestMigrationLogin(testUrl, environment);
		}

		const production = isProductionEnv(environment);

		assertRuntimeConnection(environment, connection);

		if (production) {
			assertNoPlaceholderSecrets({ MIGRATION_DATABASE_URL: environment.MIGRATION_DATABASE_URL });
		}

		// A schema-only deployment need not carry the separate operations credential.
		if (testUrl || (production && environment.OPERATIONS_DATABASE_URL?.trim())) {
			resolveOperationsDatabase(environment, connection, tenancy);
		}

		return connection;
	}

	async function withDatabase<T>({
		environment,
		operation,
		provision = false,
		connection,
		mayManageRoles = true,
	}: {
		readonly environment: Environment;
		readonly operation: (db: MigrationDatabase) => Promise<T>;
		/** Create the local roles before the operation. */
		readonly provision?: boolean;
		readonly connection?: DatabaseConnectionOptions;
		/** False leaves the local operations role as it is. */
		readonly mayManageRoles?: boolean;
	}): Promise<T> {
		const resolved = resolvedConnection(environment, connection);

		if (provision && !isProductionEnv(environment)) {
			await provisionEnvironmentDatabase(environment, tenancy, runtimeGrants);
		}

		return withMigrationDatabase(resolved, operation, {
			environment,
			runtimeGrants,
			provision: mayManageRoles,
		});
	}

	async function load(): Promise<readonly Migration[]> {
		const migrations = await loadMigrationsFromDirectory(directory);

		assertAccountSchemaMatches(migrations, {
			tenancy,
			scim: options.scim === true,
		});

		return Object.freeze(migrations);
	}

	const print = (report: MigrationReport | undefined) => report?.log ?? console.log;

	/** Outside production an RLS database without a workspace gets workspace 1. */
	async function initializeWorkspace(
		db: MigrationDatabase,
		environment: Environment,
	): Promise<void> {
		if (tenancy !== 'rls' || isProductionEnv(environment)) {
			return;
		}

		if (!db.begin) {
			throw new Error('Workspace initialization requires a migration transaction.');
		}

		await db.begin(async (transaction) => {
			await transaction.unsafe('LOCK TABLE tenant IN SHARE ROW EXCLUSIVE MODE');

			if ((await transaction.unsafe('SELECT id FROM tenant LIMIT 1')).length) {
				return;
			}

			const [workspace] = await transaction.unsafe<{ id: number }>(
				`INSERT INTO tenant (slug) VALUES ('${LOCAL_WORKSPACE_SLUG}') RETURNING id`,
			);

			if (workspace?.id !== 1) {
				throw new Error(
					'The local default workspace must use ID 1. Restore it explicitly or reset the disposable database with migrate:fresh.',
				);
			}
		});
	}

	function validator(environment: Environment, url: string) {
		if (tenancy !== 'rls') {
			return undefined;
		}

		const query = postgresTenantSchemaProblemsSql(
			{
				runtimeGrants,
				unisolatedTables: { exempt: sharedPostgresRelations(environment) },
			},
			postgresUrlUsername(url) ?? undefined,
		);

		return async (db: MigrationDatabase) => {
			const problems = await db.unsafe<{ name: string; reason: string }>(query);

			if (problems.length) {
				throw tenantSchemaFailure(problems);
			}
		};
	}

	function apply(
		environment: Environment,
		report?: MigrationReport,
		connection?: DatabaseConnectionOptions,
		loadInventory = load,
	) {
		const log = print(report);

		const selected = connection ?? resolveDatabaseOptions(environment);

		return withDatabase({
			environment,
			provision: report?.provision ?? true,
			connection: selected,
			mayManageRoles: report?.provision,
			operation: async (db) => {
				const applied = await runPendingMigrations(db, await loadInventory(), {
					onMigration: (name) => log(`Migrating ${name}...`),
					validate: validator(environment, selected.url),
				});

				await initializeWorkspace(db, environment);

				return applied;
			},
		});
	}

	const commands: MigrationCommands = Object.freeze({
		async migrate(input: Environment, report?: MigrationReport) {
			return apply(resolveEnvironment(input), report);
		},
		async rollback(
			input: Environment,
			controls: MigrationReport & { force?: boolean; step?: number } = {},
		) {
			const environment = resolveEnvironment(input);

			if (isProductionEnv(environment) && controls.force !== true) {
				throw new Error(
					`Rollback changes the database schema in the ${effectiveAppEnv(environment)} environment; pass --force to confirm.`,
				);
			}

			const log = print(controls);

			return withDatabase({
				environment,
				operation: async (db) =>
					rollbackDatabase(db, await load(), {
						onMigration: (name) => log(`Rolling back ${name}...`),
						onRolledBack: (name) => log(`Rolled back ${name}.`),
						step: controls.step,
					}),
			});
		},
		async status(input: Environment) {
			const environment = resolveEnvironment(input);

			return withMigrationStatusDatabase(resolvedConnection(environment), environment, async (db) =>
				getMigrationStatus(db, await load()),
			);
		},
		withDatabase<T>(input: Environment, operation: (db: MigrationDatabase) => Promise<T>) {
			return withDatabase({ environment: resolveEnvironment(input), operation });
		},
		async fresh(input: Environment, report?: MigrationReport) {
			const environment = resolveEnvironment(input);

			if (isProductionEnv(environment)) {
				throw new Error('migrate:fresh is only available in development/test environments.');
			}

			// Report one completion after rebuilding the application schema.
			const connection = resolveDatabaseOptions(environment);

			await withDatabase({
				environment,
				provision: report?.provision ?? true,
				connection,
				mayManageRoles: report?.provision,
				operation: async (db) => {
					await freshDatabase(db, await load(), {
						environment,
						validate: validator(environment, connection.url),
					});
					await initializeWorkspace(db, environment);
				},
			});
		},
	});

	async function migrateFromBoot(
		environment: Environment,
		connection: DatabaseConnectionOptions,
		runMigrate: boolean,
		inspectInventory = false,
	): Promise<readonly Migration[]> {
		let inventory: readonly Migration[] | undefined;

		const loadInventory = async () => (inventory ??= await load());

		if (runMigrate) {
			await apply(environment, undefined, connection, loadInventory);
		} else {
			resolvedConnection(environment, connection);
		}

		return inspectInventory ? loadInventory() : [];
	}

	return { commands, migrateFromBoot, loadMigrations: load };
}

export type { MigrationCommands };
export { composeMigrationCommands };
