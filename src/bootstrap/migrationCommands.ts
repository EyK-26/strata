import {
	freshDatabase,
	getMigrationStatus,
	loadMigrationsFromDirectory,
	migrateDatabase,
	rollbackDatabase,
} from '@getstrata/core/database/migrations';
import type { MigrationDatabase, MigrationStatus } from '@getstrata/core/database/migrations/types';
import type { DatabaseConnectionOptions } from '@getstrata/core/database/session';
import { effectiveAppEnv, isProductionEnv } from '@getstrata/core/runtime/appEnv';
import type { PostgresRuntimeGrants } from '@getstrata/core/tenant/enableTenantRls';

import { withMigrationDatabase } from './databaseCommands';

type Environment = Readonly<Record<string, string | undefined>>;

/** The development database URLs an application's defaults may supply. */
const DATABASE_DEFAULTS = [
	'DATABASE_URL',
	'MIGRATION_DATABASE_URL',
	'OPERATIONS_DATABASE_URL',
] as const;

interface MigrationCommandOptions {
	/** Absolute path of the directory whose files are the application's migrations. */
	readonly directory: string;
	readonly tenancy: 'none' | 'rls';
	/** The application's defaults; only the database URLs apply, and only outside production. */
	readonly defaults: Environment;
	readonly database: (environment: Environment) => DatabaseConnectionOptions;
	readonly ensureDatabase?: (options: {
		provision: boolean;
		environment?: Environment;
	}) => Promise<unknown>;
	/** RLS: the runtime role's privileges on the application's own tables. */
	readonly runtimeGrants?: PostgresRuntimeGrants;
	/** Replaces the apply step; rollback, status and fresh always read `directory`. */
	readonly migrate?: (environment?: Environment) => Promise<void> | Promise<number>;
}

interface MigrationReport {
	/** Receives one line per migration as it runs; console.log when omitted. */
	readonly log?: (line: string) => void;
}

interface MigrationCommands {
	/** Provision the roles, then apply pending migrations; returns how many ran. */
	migrate(environment: Environment, report?: MigrationReport): Promise<number | undefined>;
	/**
	 * Roll back the latest batch; returns how many migrations were rolled back. Outside local,
	 * development and test environments it runs only with `force`.
	 */
	rollback(
		environment: Environment,
		options?: MigrationReport & { readonly force?: boolean },
	): Promise<number>;
	/** Applied, pending and missing migrations, without granting runtime privileges. */
	status(environment: Environment): Promise<MigrationStatus[]>;
	/** Development and test only: roll back everything, then migrate again. */
	fresh(environment: Environment): Promise<void>;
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
 * does, owns one migration connection and closes it.
 */
function createMigrationCommands(options: MigrationCommandOptions): MigrationCommands {
	const { directory, tenancy, defaults, database, ensureDatabase, runtimeGrants } = options;

	/** Outside production, a missing runtime URL takes the application's development URLs. */
	function resolveEnvironment(input: Environment): Environment {
		const environment: Record<string, string | undefined> = { ...input };

		if (
			!isProductionEnv(environment) &&
			!environment.APP_DATABASE_URL?.trim() &&
			!environment.DATABASE_URL?.trim()
		) {
			for (const name of DATABASE_DEFAULTS) {
				if (!environment[name]?.trim()) {
					environment[name] = defaults[name];
				}
			}
		}

		return Object.freeze({ ...environment, TENANCY_DRIVER: tenancy });
	}

	async function withDatabase<T>(
		environment: Environment,
		provision: boolean,
		operation: (db: MigrationDatabase) => Promise<T>,
		grantRuntimePrivileges = true,
	): Promise<T> {
		await ensureDatabase?.({ provision, environment });

		return withMigrationDatabase(database(environment), async (db) => operation(db), {
			environment,
			grantRuntimePrivileges,
			runtimeGrants,
		});
	}

	const load = () => loadMigrationsFromDirectory(directory);

	const print = (report: MigrationReport | undefined) => report?.log ?? console.log;

	async function apply(input: Environment, report?: MigrationReport) {
		const environment = resolveEnvironment(input);

		const log = print(report);

		return withDatabase(environment, true, async (db) =>
			migrateDatabase(db, await load(), { onMigration: (name) => log(`Migrating ${name}...`) }),
		);
	}

	const custom = options.migrate;

	return Object.freeze({
		async migrate(input: Environment, report?: MigrationReport) {
			if (!custom) {
				return apply(input, report);
			}

			const applied = await custom(resolveEnvironment(input));

			return typeof applied === 'number' ? applied : undefined;
		},
		async rollback(input: Environment, controls: MigrationReport & { force?: boolean } = {}) {
			const environment = resolveEnvironment(input);

			if (isProductionEnv(environment) && controls.force !== true) {
				throw new Error(
					`Rollback changes the database schema in the ${effectiveAppEnv(environment)} environment; pass --force to confirm.`,
				);
			}

			const log = print(controls);

			return withDatabase(environment, false, async (db) =>
				rollbackDatabase(db, await load(), {
					onMigration: (name) => log(`Rolling back ${name}...`),
					onRolledBack: (name) => log(`Rolled back ${name}.`),
				}),
			);
		},
		async status(input: Environment) {
			const environment = resolveEnvironment(input);

			return withDatabase(
				environment,
				false,
				async (db) => getMigrationStatus(db, await load()),
				false,
			);
		},
		withDatabase<T>(input: Environment, operation: (db: MigrationDatabase) => Promise<T>) {
			return withDatabase(resolveEnvironment(input), false, operation);
		},
		async fresh(input: Environment) {
			const environment = resolveEnvironment(input);

			if (isProductionEnv(environment)) {
				throw new Error('migrate:fresh is only available in development/test environments.');
			}

			// No per-migration lines: the runner reports downs and ups through one callback.
			await withDatabase(environment, true, async (db) =>
				freshDatabase(db, await load(), { destructive: true, environment }),
			);
		},
	});
}

export type { MigrationCommandOptions, MigrationCommands, MigrationReport };
export { createMigrationCommands };
