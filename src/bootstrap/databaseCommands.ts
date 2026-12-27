import { defineEnvSchema, resolveEnv } from '#core/config/envSchema';
import type { MigrationDatabase } from '#core/database/migrations/types';
import { DEFAULT_POOL_TIMEOUT_SECONDS } from '#core/database/postgresNative';
import type { DatabaseConnectionOptions } from '#core/database/session';
import { isProductionEnv } from '#core/runtime/appEnv';
import {
	assertPostgresApplicationDatabase,
	openPostgresAdminConnection,
	POSTGRES_APP_ROLE,
	POSTGRES_APP_ROLE_PASSWORD,
	postgresDatabaseNameFromUrl,
	type PostgresRuntimeGrants,
	postgresUrlPassword,
	postgresUrlUsername,
	quoteSqlIdentifier,
	resolvePostgresAdminUrl,
} from '#core/tenant/enableTenantRls';

import { assertNoPlaceholderSecrets } from './credentialPlaceholders';
import { grantMigrationDatabaseRoles, provisionDatabaseRoles } from './databaseProvisioning';
import { resolveLocalOperationsRole } from './postgresOperationsRole.ts';

export { postgresOperationsRoleSql } from './postgresOperationsRole.ts';

type Environment = Readonly<Record<string, string | undefined>>;

const POSTGRES_SCHEMES: readonly string[] = Object.freeze(['postgres', 'postgresql']);

/**
 * The URL's scheme, lowercased. A single letter is a Windows drive, and text before a colon
 * counts as a scheme only when it is a PostgreSQL scheme or `//` follows it, so a value such as
 * `admin:password@host/app` is never reported back.
 */
function urlScheme(url: string): string | undefined {
	const match = /^([a-z][a-z0-9+.-]*):(\/\/)?/i.exec(url.trim());

	const scheme = match?.[1]?.toLowerCase();

	return scheme !== undefined &&
		scheme.length > 1 &&
		(match?.[2] !== undefined || POSTGRES_SCHEMES.includes(scheme))
		? scheme
		: undefined;
}

function describeScheme(scheme: string | undefined): string {
	return scheme === undefined ? 'is not a database URL' : `starts with "${scheme}:"`;
}

/**
 * A server URL needs `//` and something after it (`postgres:///app` reaches a local socket);
 * `postgres:`, `postgres://` or `postgres:local` would otherwise fail only at connect time.
 * The message names the scheme alone, so nothing from the URL's credentials is shown.
 */
function assertCompleteServerUrl(url: string, scheme: string, source: string): void {
	if (!/^[^:]+:\/\/\S+$/.test(url.trim()) || !URL.canParse(url.trim())) {
		throw new TypeError(
			`${source} is an incomplete ${scheme}: URL. Expected ${scheme}://host/database.`,
		);
	}
}

/**
 * The configured database URL must be a complete PostgreSQL URL. As above, only a recognised
 * scheme is reported.
 */
export function assertPostgresDatabaseUrl(url: string, variable: string): void {
	const scheme = urlScheme(url);

	if (scheme === undefined || !POSTGRES_SCHEMES.includes(scheme)) {
		throw new TypeError(
			`${variable} ${describeScheme(scheme)}. Expected a postgres:// or postgresql:// URL.`,
		);
	}

	assertCompleteServerUrl(url, scheme, variable);
	assertPostgresApplicationDatabase(postgresDatabaseNameFromUrl(url));
}

/** Native timer settings and framework pool wait are seconds, not query deadlines. */
const databasePoolEnvSchema = defineEnvSchema({
	DB_POOL_MAX: { integer: true, minimum: 1, maximum: 2_147_483_647, default: '5' },
	DB_POOL_IDLE_TIMEOUT: { integer: true, minimum: 0, maximum: 2_147_483, default: '30' },
	DB_POOL_MAX_LIFETIME: { integer: true, minimum: 0, maximum: 2_147_483, default: '3600' },
	DB_CONNECTION_TIMEOUT: { integer: true, minimum: 0, maximum: 2_147_483, default: '10' },
	DATABASE_POOL_TIMEOUT: {
		integer: true,
		minimum: 1,
		maximum: 2_147_483,
		default: String(DEFAULT_POOL_TIMEOUT_SECONDS),
	},
});

/** Resolve a configuration snapshot without opening a connection or mutating the environment. */
export function resolveDatabaseOptions(
	environment: Environment,
	defaults: { defaultUrl?: string } = {},
): DatabaseConnectionOptions {
	const production = isProductionEnv(environment);

	const variable = (['APP_DATABASE_URL', 'DATABASE_URL'] as const).find((name) =>
		environment[name]?.trim(),
	);

	const url = variable
		? environment[variable]?.trim()
		: production
			? undefined
			: defaults.defaultUrl?.trim();

	if (!url) {
		throw new Error('DATABASE_URL or APP_DATABASE_URL is required in production/staging.');
	}

	// A URL for another database fails before anything opens. Only a recognised scheme is
	// reported, so credentials in the URL never reach the message.
	assertPostgresDatabaseUrl(url, variable ?? "the application's default database URL");

	const pool = resolveEnv(databasePoolEnvSchema, environment);

	return Object.freeze({
		url,
		max: pool.DB_POOL_MAX,
		idleTimeout: pool.DB_POOL_IDLE_TIMEOUT,
		maxLifetime: pool.DB_POOL_MAX_LIFETIME,
		connectionTimeout: pool.DB_CONNECTION_TIMEOUT,
		poolTimeout: pool.DATABASE_POOL_TIMEOUT,
	});
}

interface ProvisionDatabaseOptions {
	readonly runtimeUrl: string;
	readonly migrationUrl?: string;
	readonly production: boolean;
	readonly provision?: boolean;
	/** Defer table and sequence grants until the built-in migration finishes. */
	readonly beforeMigration?: boolean;
	readonly rls?: boolean;
	readonly operationsUrl?: string;
	/** RLS: the runtime privileges of the application's own tables (see `withMigrationDatabase`). */
	readonly runtimeGrants?: PostgresRuntimeGrants;
	readonly sharedRelations?: readonly string[];
}

/** Resolve without provisioning unless the caller explicitly requests it. */
export async function ensureDatabase(options: ProvisionDatabaseOptions): Promise<string> {
	assertPostgresDatabaseUrl(options.runtimeUrl, 'The application database configuration');

	if (options.provision !== true) {
		return options.runtimeUrl;
	}

	if (options.production) {
		assertNoPlaceholderSecrets({
			DATABASE_URL: options.runtimeUrl,
			MIGRATION_DATABASE_URL: options.migrationUrl,
			OPERATIONS_DATABASE_URL: options.operationsUrl,
		});

		if (!options.migrationUrl?.trim()) {
			throw new Error('MIGRATION_DATABASE_URL is required for production/staging provisioning.');
		}

		if (!postgresUrlPassword(options.runtimeUrl)) {
			throw new Error(
				'Set the runtime role password in DATABASE_URL for production/staging provisioning.',
			);
		}
	}

	const operations =
		options.rls && !options.production ? resolveLocalOperationsRole(options) : undefined;

	const runtimeRole = postgresUrlUsername(options.runtimeUrl);

	if (!runtimeRole?.trim()) {
		throw new Error(
			'Database provisioning requires an explicit runtime login in the database URL.',
		);
	}

	quoteSqlIdentifier(runtimeRole, 'runtime role');

	const migrationRole = postgresUrlUsername(options.migrationUrl ?? '') ?? 'postgres';

	if (options.production && (runtimeRole === migrationRole || runtimeRole === 'postgres')) {
		throw new Error(
			'Production/staging provisioning requires a restricted runtime login distinct from the migration login.',
		);
	}

	// Local invocations with the administrator in both slots still prepare the default app role.
	const role =
		runtimeRole === migrationRole || runtimeRole === 'postgres' ? undefined : runtimeRole;

	await provisionDatabaseRoles(
		{
			runtimeUrl: options.runtimeUrl,
			migrationUrl: options.migrationUrl,
			production: options.production,
			rls: options.rls,
			runtimeGrants: options.runtimeGrants,
			unisolatedTables: { exempt: options.sharedRelations ?? [] },
			beforeMigration: options.beforeMigration,
			// A missing role is created with the password the application connects with.
			password: (role && postgresUrlPassword(options.runtimeUrl)) || POSTGRES_APP_ROLE_PASSWORD,
			role,
			preserveExistingRole: role !== undefined && role !== POSTGRES_APP_ROLE,
		},
		operations,
	);

	return options.runtimeUrl;
}

/** A status command needs a login with SELECT on the history, not a provisioning role. */
export async function withMigrationStatusDatabase<T>(
	options: DatabaseConnectionOptions,
	environment: Environment,
	operation: (database: MigrationDatabase) => Promise<T>,
): Promise<T> {
	const migrationUrl = environment.MIGRATION_DATABASE_URL?.trim();

	const url = migrationUrl ? resolvePostgresAdminUrl(options.url, migrationUrl) : options.url;

	const expected = postgresDatabaseNameFromUrl(options.url);

	const { createBunSqlPool } = await import('#core/database/bunSql');

	const connection = createBunSqlPool({ ...options, url, max: 1 });

	try {
		const [current] = await connection.unsafe<Array<{ name: string }>>(
			'SELECT current_database() AS name',
		);

		if (current?.name !== expected) {
			throw new Error(
				'PostgreSQL connection reached a different database. Refusing migration status.',
			);
		}

		return await operation(connection);
	} finally {
		await connection.close();
	}
}

/**
 * Schema commands own one connection, including grants and cleanup.
 * `runtimeGrants` declares the runtime role's privileges on the application's own tables
 * under `TENANCY_DRIVER=rls` where they differ from the tenant-owned default. Undeclared,
 * a table with row security receives the default and a plain table keeps the grants its
 * migrations write.
 */
export async function withMigrationDatabase<T>(
	options: DatabaseConnectionOptions,
	operation: (database: MigrationDatabase) => Promise<T>,
	controls: {
		readonly environment?: Environment;
		readonly grantRuntimePrivileges?: boolean;
		readonly runtimeGrants?: PostgresRuntimeGrants;
		/** False leaves the local operations role as it is. */
		readonly provision?: boolean;
	} = {},
): Promise<T> {
	const environment = Object.freeze({ ...(controls.environment ?? process.env) });

	const connection = await openPostgresAdminConnection({
		runtimeUrl: options.url,
		migrationUrl: environment.MIGRATION_DATABASE_URL,
		production: isProductionEnv(environment),
	});

	try {
		const result = await operation(connection);

		if (controls.grantRuntimePrivileges !== false) {
			await grantMigrationDatabaseRoles(
				connection,
				options.url,
				environment,
				{},
				controls.runtimeGrants,
				controls.provision,
			);
		}

		return result;
	} finally {
		await connection.close?.();
	}
}
