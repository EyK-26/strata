import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';
import { runWithSqlDialect } from '@getstrata/core/database/dialect';
import type { MigrationDatabase } from '@getstrata/core/database/migrations/types';
import type { DatabaseConnectionOptions } from '@getstrata/core/database/session';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';
import {
	ensurePostgresDatabaseAndAppRole,
	grantPostgresAppRolePrivileges,
	openPostgresAdminConnection,
	POSTGRES_APP_ROLE_PASSWORD,
	postgresDatabaseNameFromUrl,
} from '@getstrata/core/tenant/enableTenantRls';

import {
	ensureLocalPostgresOperationsRole,
	resolveLocalOperationsRole,
} from './postgresOperationsRole.ts';

export { postgresOperationsRoleSql } from './postgresOperationsRole.ts';

type Environment = Readonly<Record<string, string | undefined>>;

type Driver = DatabaseConnectionOptions['driver'];

const POSTGRES_SCHEMES: readonly string[] = Object.freeze(['postgres', 'postgresql']);

/** Recognised so that a SQLite URL left over from an older release is named in the error. */
const KNOWN_SCHEMES: ReadonlySet<string> = new Set([...POSTGRES_SCHEMES, 'sqlite']);

const SQLITE_REMOVED = 'SQLite is no longer supported; Strata requires PostgreSQL';

/**
 * The URL's scheme, lowercased. A single letter is a Windows drive, and text before a colon
 * counts as a scheme only when it is a database scheme or `//` follows it, so a value such as
 * `admin:password@host/app` is never reported back.
 */
function urlScheme(url: string): string | undefined {
	const match = /^([a-z][a-z0-9+.-]*):(\/\/)?/i.exec(url.trim());

	const scheme = match?.[1]?.toLowerCase();

	return scheme !== undefined &&
		scheme.length > 1 &&
		(match?.[2] !== undefined || KNOWN_SCHEMES.has(scheme))
		? scheme
		: undefined;
}

function describeScheme(scheme: string | undefined): string {
	return scheme === undefined ? 'is not a database URL' : `starts with "${scheme}:"`;
}

function assertNotSqlite(scheme: string | undefined, source: string): void {
	if (scheme === 'sqlite') {
		throw new TypeError(
			`${source} is a sqlite: URL. ${SQLITE_REMOVED}: expected a postgres:// or postgresql:// URL.`,
		);
	}
}

/**
 * A server URL needs `//` and something after it (`postgres:///app` reaches a local socket);
 * `postgres:`, `postgres://` or `postgres:local` would otherwise fail only at connect time.
 * The message names the scheme alone, so nothing from the URL's credentials is shown.
 */
function assertCompleteServerUrl(url: string, scheme: string, source: string): void {
	if (!/^[^:]+:\/\/\S+$/.test(url.trim())) {
		throw new TypeError(
			`${source} is an incomplete ${scheme}: URL. Expected ${scheme}://host/database.`,
		);
	}
}

/**
 * An assembly that declares no driver takes it from the URL, so the URL must name one and
 * be complete. As above, only a recognised scheme is reported.
 */
export function assertDatabaseUrlNamesDriver(url: string, variable: string): void {
	const scheme = urlScheme(url);

	assertNotSqlite(scheme, variable);

	if (scheme === undefined || !POSTGRES_SCHEMES.includes(scheme)) {
		throw new TypeError(
			`${variable} ${describeScheme(scheme)}. Expected a postgres:// or postgresql:// URL.`,
		);
	}

	assertCompleteServerUrl(url, scheme, variable);
}

/** Native timer settings and framework pool wait are seconds, not query deadlines. */
const databasePoolEnvSchema = defineEnvSchema({
	DB_POOL_MAX: { integer: true, minimum: 1, maximum: 2_147_483_647, default: '5' },
	DB_POOL_IDLE_TIMEOUT: { integer: true, minimum: 0, maximum: 2_147_483, default: '30' },
	DB_POOL_MAX_LIFETIME: { integer: true, minimum: 0, maximum: 2_147_483, default: '3600' },
	DB_CONNECTION_TIMEOUT: { integer: true, minimum: 0, maximum: 2_147_483, default: '10' },
	DATABASE_POOL_TIMEOUT: { integer: true, minimum: 1, maximum: 2_147_483, default: '10' },
});

/** Resolve a configuration snapshot without opening a connection or mutating the environment. */
export function resolveDatabaseOptions(
	environment: Environment,
	defaults: { driver: Driver; defaultUrl?: string },
): DatabaseConnectionOptions {
	if (defaults.driver !== 'pgsql') {
		throw new TypeError(
			`Unsupported database driver "${String(defaults.driver)}". ${SQLITE_REMOVED}.`,
		);
	}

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

	const scheme = urlScheme(url);

	const source = variable ?? "the application's default database URL";

	assertNotSqlite(scheme, source);

	// A URL for another database fails before anything opens. Only a recognised scheme is
	// reported, so credentials in the URL never reach the message.
	if (scheme === undefined || !POSTGRES_SCHEMES.includes(scheme)) {
		throw new TypeError(
			`This application uses the pgsql driver, but ${source} ${describeScheme(scheme)}. Expected a postgres:// or postgresql:// URL.`,
		);
	}

	assertCompleteServerUrl(url, scheme, source);

	const pool = resolveEnv(databasePoolEnvSchema, environment);

	return Object.freeze({
		driver: 'pgsql',
		url,
		max: pool.DB_POOL_MAX,
		idleTimeout: pool.DB_POOL_IDLE_TIMEOUT,
		maxLifetime: pool.DB_POOL_MAX_LIFETIME,
		connectionTimeout: pool.DB_CONNECTION_TIMEOUT,
		poolTimeout: pool.DATABASE_POOL_TIMEOUT,
	});
}

interface ProvisionDatabaseOptions {
	readonly driver: 'pgsql';
	readonly runtimeUrl: string;
	readonly migrationUrl?: string;
	readonly password?: string;
	readonly production: boolean;
	readonly provision?: boolean;
	readonly rls?: boolean;
	readonly operationsUrl?: string;
}

/** Resolve without provisioning unless the caller explicitly requests it. */
export async function ensureDatabase(options: ProvisionDatabaseOptions): Promise<string> {
	if (options.provision !== true) {
		return options.runtimeUrl;
	}

	if (options.production) {
		if (!options.migrationUrl?.trim()) {
			throw new Error('MIGRATION_DATABASE_URL is required for production/staging provisioning.');
		}

		if (!options.password?.trim() || options.password === POSTGRES_APP_ROLE_PASSWORD) {
			throw new Error(
				'Set an explicit non-development STRATA_APP_PASSWORD for production/staging provisioning.',
			);
		}
	}

	const operations =
		options.rls && !options.production ? resolveLocalOperationsRole(options) : undefined;

	await ensurePostgresDatabaseAndAppRole({
		runtimeUrl: options.runtimeUrl,
		migrationUrl: options.migrationUrl,
		password: options.password ?? POSTGRES_APP_ROLE_PASSWORD,
	});

	if (operations) {
		const admin = await openPostgresAdminConnection({
			runtimeUrl: options.runtimeUrl,
			migrationUrl: options.migrationUrl,
		});

		try {
			await ensureLocalPostgresOperationsRole(admin, operations, { APP_ENV: 'local' });
		} finally {
			await admin.close?.();
		}
	}

	return options.runtimeUrl;
}

/** Schema commands own one connection, including dialect selection, grants and cleanup. */
export async function withMigrationDatabase<T>(
	options: DatabaseConnectionOptions,
	operation: (database: MigrationDatabase) => Promise<T>,
	controls: { readonly environment?: Environment; readonly grantRuntimePrivileges?: boolean } = {},
): Promise<T> {
	const environment = Object.freeze({ ...(controls.environment ?? process.env) });

	const connection = await openPostgresAdminConnection({
		runtimeUrl: options.url,
		migrationUrl: environment.MIGRATION_DATABASE_URL,
	});

	try {
		const result = await runWithSqlDialect(options.driver, () => operation(connection));

		if (controls.grantRuntimePrivileges !== false) {
			await grantPostgresAppRolePrivileges(connection, {
				database: postgresDatabaseNameFromUrl(options.url),
			});

			if (
				!isProductionEnv(environment) &&
				environment.TENANCY_DRIVER === 'rls' &&
				environment.OPERATIONS_DATABASE_URL?.trim()
			) {
				const operations = resolveLocalOperationsRole({
					runtimeUrl: options.url,
					migrationUrl: environment.MIGRATION_DATABASE_URL,
					operationsUrl: environment.OPERATIONS_DATABASE_URL,
				});

				await ensureLocalPostgresOperationsRole(connection, operations, environment);
			}
		}

		return result;
	} finally {
		await connection.close?.();
	}
}
