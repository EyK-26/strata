import { assertBunSqlPoolOptions, createBunSqlPool } from '#core/database/postgresNative';
import type { DatabaseConnectionOptions, SqlStatement } from '#core/database/session';
import type { PostgresRuntimeGrants } from '#core/workspace/enableWorkspaceRls';

import {
	assertPostgresDatabaseUrl,
	ensureDatabase,
	resolveDatabaseOptions,
} from './databaseCommands';
import { sharedPostgresRelations } from './databaseProvisioning';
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

/** Give `work` one connection of its own, which closes however the work ends. */
export async function withDatabaseConnection<T>(
	options: DatabaseConnectionOptions,
	work: (execute: <Row>(statement: SqlStatement) => Promise<readonly Row[]>) => Promise<T>,
): Promise<T> {
	const connection = createBunSqlPool({ ...options, max: 1 });

	try {
		return await work(<Row>({ text, params }: SqlStatement) =>
			connection.unsafe<Row[]>(text, params),
		);
	} finally {
		await connection.close();
	}
}

/** Check the application's resolved connection before provisioning or opening a pool. */
export function assertRuntimeConnection(
	environment: Environment,
	connection: DatabaseConnectionOptions,
	workspaces: boolean,
): void {
	assertPostgresDatabaseUrl(connection.url, 'The application database configuration');
	assertBunSqlPoolOptions(connection);
	assertResolvedDatabaseSecrets(environment, connection.url, workspaces);
}

/** Create the local database and roles the environment's URLs name, before its migrations run. */
export async function provisionEnvironmentDatabase(
	environment: Environment,
	workspaces: boolean,
	runtimeGrants?: PostgresRuntimeGrants,
): Promise<void> {
	await ensureDatabase({
		runtimeUrl: resolveDatabaseOptions(environment).url,
		migrationUrl: environment.MIGRATION_DATABASE_URL,
		workspaces,
		...(workspaces
			? {
					operationsUrl: environment.OPERATIONS_DATABASE_URL,
					runtimeGrants,
					sharedRelations: sharedPostgresRelations(environment),
				}
			: {}),
	});
}
