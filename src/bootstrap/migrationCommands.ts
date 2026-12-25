import {
	freshDatabase,
	getMigrationStatus,
	loadMigrationsFromDirectory,
	migrateDatabase,
	rollbackDatabase,
} from '@getstrata/core/database/migrations';
import type {
	Migration,
	MigrationDatabase,
	MigrationStatus,
} from '@getstrata/core/database/migrations/types';
import type { DatabaseConnectionOptions } from '@getstrata/core/database/session';
import { effectiveAppEnv, isProductionEnv } from '@getstrata/core/runtime/appEnv';
import {
	type PostgresRuntimeGrants,
	postgresTenantSchemaProblemsSql,
	postgresUrlUsername,
} from '@getstrata/core/tenant/enableTenantRls';

import { LOCAL_WORKSPACE_SLUG } from './auth/accountSchema';
import { assertAccountSchemaMatches } from './auth/accountSchemaCheck';
import { assertNoPlaceholderSecrets } from './credentialPlaceholders';
import { withMigrationDatabase, withMigrationStatusDatabase } from './databaseCommands';
import { sharedPostgresRelations, tenantSchemaFailure } from './databaseProvisioning';
import { resolveOperationsDatabase } from './operationsDatabase';
import { assertRuntimeConnection, suppliedEnvironment } from './resolvedDatabase';
import { assertResolvedTestDatabase, selectedTestDatabase } from './testDatabase';

type Environment = Readonly<Record<string, string | undefined>>;

interface MigrationCommandOptions {
	/** Absolute path of the directory whose files are the application's migrations. */
	readonly directory: string;
	/** The conventional directory is optional when an application has no file migrations. */
	readonly allowMissingDirectory?: boolean;
	readonly tenancy: 'none' | 'rls';
	/** The application's directory. */
	readonly root?: string;
	/** The auth configuration selects SCIM, whose tables the migrations have to write. */
	readonly scim?: boolean;
	readonly database: (environment: Environment) => DatabaseConnectionOptions;
	readonly ensureDatabase?: (options: {
		provision: boolean;
		/** A built-in migration will reconcile local operations grants on the resulting schema. */
		beforeMigration?: boolean;
		environment?: Environment;
		/** The declared grants, with those of the integrations that are on. */
		runtimeGrants?: PostgresRuntimeGrants;
	}) => Promise<unknown>;
	/** RLS: the runtime role's privileges on the application's own tables. */
	readonly runtimeGrants?: PostgresRuntimeGrants;
	/** Initialize workspace 1 on an empty generated RLS database in local/test environments. */
	readonly initializeLocalWorkspace?: boolean;
	/** Replaces the apply step; rollback, status and fresh always read `directory`. */
	readonly migrate?: (environment?: Environment) => Promise<void> | Promise<number>;
}

interface MigrationReport {
	/** Receives one line per migration as it runs; console.log when omitted. */
	readonly log?: (line: string) => void;
	/** False for a migration login that may not manage roles: they exist already. */
	readonly provision?: boolean;
}

interface MigrationCommands {
	/** Provision the roles, then apply pending migrations; returns how many ran. */
	migrate(environment: Environment, report?: MigrationReport): Promise<number | undefined>;
	/**
	 * Roll back the latest batch or the specified number of migrations in reverse application
	 * order. Outside local, development and test environments it runs only with `force`.
	 */
	rollback(
		environment: Environment,
		options?: MigrationReport & { readonly force?: boolean; readonly step?: number },
	): Promise<number>;
	/** Applied, pending, changed and missing migrations, without granting runtime privileges. */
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
	const { directory, tenancy, database, runtimeGrants } = options;

	const provisioning = options.ensureDatabase;

	const ensureDatabase =
		provisioning &&
		((selected: Parameters<typeof provisioning>[0]) =>
			provisioning(runtimeGrants ? { ...selected, runtimeGrants } : selected));

	/** A blank variable is an unset one. */
	function resolveEnvironment(input: Environment): Environment {
		return Object.freeze({ ...suppliedEnvironment(input), TENANCY_DRIVER: tenancy });
	}

	function resolvedConnection(
		environment: Environment,
		connection = database(environment),
	): DatabaseConnectionOptions {
		const testUrl = selectedTestDatabase(environment);

		if (testUrl) {
			assertResolvedTestDatabase(testUrl, connection.url, environment);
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

	async function withDatabase<T>(
		environment: Environment,
		provision: boolean,
		operation: (db: MigrationDatabase) => Promise<T>,
		grantRuntimePrivileges = true,
		connection?: DatabaseConnectionOptions,
		mayManageRoles = true,
	): Promise<T> {
		const resolved = resolvedConnection(environment, connection);

		const localProvision = provision && !isProductionEnv(environment);

		await ensureDatabase?.({
			provision: localProvision,
			environment,
			...(localProvision ? { beforeMigration: true } : {}),
		});

		return withMigrationDatabase(resolved, operation, {
			environment,
			grantRuntimePrivileges,
			runtimeGrants,
			provision: mayManageRoles,
		});
	}

	async function load(): Promise<readonly Migration[]> {
		const migrations = await loadMigrationsFromDirectory(directory, {
			allowMissing: options.allowMissingDirectory,
		});

		assertAccountSchemaMatches(migrations, {
			tenancy,
			scim: options.scim === true,
			root: options.root,
		});

		return Object.freeze(migrations);
	}

	/** Production databases are never reset, so no command is offered there. */
	function resetHint(environment: Environment): string | undefined {
		if (isProductionEnv(environment)) {
			return undefined;
		}

		return selectedTestDatabase(environment)
			? 'reset the test database with `bun strata migrate:fresh --test`'
			: 'reset a development database with `bun strata migrate:fresh`';
	}

	const print = (report: MigrationReport | undefined) => report?.log ?? console.log;

	async function initializeWorkspace(
		db: MigrationDatabase,
		environment: Environment,
	): Promise<void> {
		if (!options.initializeLocalWorkspace || tenancy !== 'rls' || isProductionEnv(environment)) {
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

		const selected = connection ?? database(environment);

		return withDatabase(
			environment,
			report?.provision ?? true,
			async (db) => {
				const applied = await migrateDatabase(db, await loadInventory(), {
					resetHint: resetHint(environment),
					onMigration: (name) => log(`Migrating ${name}...`),
					validate: validator(environment, selected.url),
				});

				await initializeWorkspace(db, environment);

				return applied;
			},
			true,
			selected,
			report?.provision,
		);
	}

	const custom = options.migrate;

	const commands: MigrationCommands = Object.freeze({
		async migrate(input: Environment, report?: MigrationReport) {
			const environment = resolveEnvironment(input);

			if (!custom) {
				return apply(environment, report);
			}

			// Custom apply steps share the same validation before their first side effect.
			if (isProductionEnv(environment) || selectedTestDatabase(environment)) {
				resolvedConnection(environment);
			}

			const applied = await custom(environment);

			return typeof applied === 'number' ? applied : undefined;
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

			return withDatabase(environment, false, async (db) =>
				rollbackDatabase(db, await load(), {
					resetHint: resetHint(environment),
					onMigration: (name) => log(`Rolling back ${name}...`),
					onRolledBack: (name) => log(`Rolled back ${name}.`),
					step: controls.step,
				}),
			);
		},
		async status(input: Environment) {
			const environment = resolveEnvironment(input);

			const connection = resolvedConnection(environment);

			await ensureDatabase?.({ provision: false, environment });

			return withMigrationStatusDatabase(connection, environment, async (db) =>
				getMigrationStatus(db, await load()),
			);
		},
		withDatabase<T>(input: Environment, operation: (db: MigrationDatabase) => Promise<T>) {
			return withDatabase(resolveEnvironment(input), false, operation);
		},
		async fresh(input: Environment, report?: MigrationReport) {
			const environment = resolveEnvironment(input);

			if (isProductionEnv(environment)) {
				throw new Error('migrate:fresh is only available in development/test environments.');
			}

			// Report one completion after rebuilding the application schema.
			const connection = database(environment);

			await withDatabase(
				environment,
				report?.provision ?? true,
				async (db) => {
					await freshDatabase(db, await load(), {
						environment,
						validate: validator(environment, connection.url),
					});
					await initializeWorkspace(db, environment);
				},
				true,
				connection,
				report?.provision,
			);
		},
	});

	async function migrateFromBoot(
		environment: Environment,
		connection: DatabaseConnectionOptions,
		production: boolean,
		runMigrate: boolean,
		inspectInventory = false,
	): Promise<readonly Migration[]> {
		let inventory: readonly Migration[] | undefined;

		const loadInventory = async () => (inventory ??= await load());

		if (!runMigrate || custom) {
			resolvedConnection(environment, connection);
			await ensureDatabase?.({ provision: !production && runMigrate, environment });
		}

		if (runMigrate) {
			if (custom) {
				await custom(environment);
			} else {
				await apply(environment, undefined, connection, loadInventory);
			}
		}

		return inspectInventory ? loadInventory() : [];
	}

	return { commands, migrateFromBoot, loadMigrations: load };
}

function createMigrationCommands(options: MigrationCommandOptions): MigrationCommands {
	return composeMigrationCommands(options).commands;
}

export type { MigrationCommandOptions, MigrationCommands, MigrationReport };
export { composeMigrationCommands, createMigrationCommands };
