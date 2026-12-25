import { assertBunSqlPoolOptions } from '@getstrata/core/database/bunSql';
import type { DatabaseConnectionOptions } from '@getstrata/core/database/session';

import { assertPostgresDatabaseUrl } from './databaseCommands';
import { assertResolvedDatabaseSecrets } from './secretsGuard';

type Environment = Readonly<Record<string, string | undefined>>;

/** `input` without its blank variables. */
export function suppliedEnvironment(input: Environment): Record<string, string> {
	return Object.fromEntries(
		Object.entries(input).filter(
			(entry): entry is [string, string] => entry[1] !== undefined && entry[1].trim() !== '',
		),
	);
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
