import type { PostgresDriver } from '../sqlDialects.ts';

interface ResolveDatabaseDriverOptions {
	url?: string;
	connection?: string;
}

const POSTGRES_CONNECTIONS = ['pgsql', 'postgres', 'postgresql'];

const POSTGRES_URL_PREFIXES = ['postgres:', 'postgresql://'];

/**
 * Kept so migrations written from earlier docs, such as
 * `createAccountStateMigration(name, resolveDatabaseDriver({ connection: 'pgsql' }))`, still
 * load. PostgreSQL is the only database: this returns `'pgsql'` for a PostgreSQL connection
 * name or URL and rejects anything else. New code passes no driver at all.
 */
function resolveDatabaseDriver(options: ResolveDatabaseDriverOptions): PostgresDriver {
	const { connection } = options;

	if (connection) {
		if (POSTGRES_CONNECTIONS.includes(connection.trim().toLowerCase())) {
			return 'pgsql';
		}

		throw new Error(`Unsupported DB_CONNECTION: ${connection}. Strata supports PostgreSQL only.`);
	}

	const url = (options.url ?? '').trim().toLowerCase();

	if (POSTGRES_URL_PREFIXES.some((prefix) => url.startsWith(prefix))) {
		return 'pgsql';
	}

	throw new Error(
		'An explicit database connection or supported database URL is required. Strata supports PostgreSQL only.',
	);
}

export type { ResolveDatabaseDriverOptions };
export { resolveDatabaseDriver };
