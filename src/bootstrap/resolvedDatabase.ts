import { assertBunSqlPoolOptions } from '@getstrata/core/database/bunSql';
import type { DatabaseConnectionOptions } from '@getstrata/core/database/session';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';

import { assertPostgresDatabaseUrl } from './databaseCommands';
import { assertResolvedDatabaseSecrets } from './secretsGuard';

type Environment = Readonly<Record<string, string | undefined>>;

const DATABASE_URLS = [
	'APP_DATABASE_URL',
	'DATABASE_URL',
	'MIGRATION_DATABASE_URL',
	'OPERATIONS_DATABASE_URL',
] as const;

const DATABASE_ENVIRONMENT_DEFAULTS: ReadonlySet<string> = new Set([
	'APP_ENV',
	'NODE_ENV',
	...DATABASE_URLS,
]);

/** Database commands need the app's environment classification and connection defaults. */
export function migrationEnvironmentDefaults(defaults: Environment): Environment {
	return Object.fromEntries(
		Object.entries(defaults).filter(([key]) => DATABASE_ENVIRONMENT_DEFAULTS.has(key)),
	);
}

/** Explicit runtime URLs and production modes exclude development connection defaults. */
export function resolveDatabaseEnvironment(input: Environment, applicationDefaults: Environment) {
	const defaults = { ...applicationDefaults };

	const supplied = Object.fromEntries(
		Object.entries(input).filter(
			(entry): entry is [string, string] => entry[1] !== undefined && entry[1].trim() !== '',
		),
	);

	const production = isProductionEnv({ ...defaults, ...supplied });

	if (production || supplied.APP_DATABASE_URL || supplied.DATABASE_URL) {
		for (const url of DATABASE_URLS) {
			delete defaults[url];
		}
	}

	return { defaults, supplied, production };
}

/** Check the application's resolved connection before provisioning or opening a pool. */
export function assertRuntimeConnection(
	environment: Readonly<Record<string, string | undefined>>,
	connection: DatabaseConnectionOptions,
): void {
	assertPostgresDatabaseUrl(connection.url, 'The application database configuration');
	assertBunSqlPoolOptions(connection);
	assertResolvedDatabaseSecrets(environment, connection.url);
}
