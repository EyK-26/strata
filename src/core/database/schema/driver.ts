type DatabaseDriver = 'pgsql';

interface ResolveDatabaseDriverOptions {
	url?: string;
	connection?: string;
}

const SQLITE_REMOVED = 'SQLite is no longer supported; Strata requires PostgreSQL.';

function normalizeConnectionName(connection: string): DatabaseDriver {
	const normalized = connection.trim().toLowerCase();

	if (normalized === 'pgsql' || normalized === 'postgres' || normalized === 'postgresql') {
		return 'pgsql';
	}

	if (normalized === 'sqlite') {
		throw new Error(`Unsupported DB_CONNECTION: ${connection}. ${SQLITE_REMOVED}`);
	}

	throw new Error(`Unsupported DB_CONNECTION: ${connection}`);
}

function resolveDatabaseDriver(options: ResolveDatabaseDriverOptions): DatabaseDriver {
	const connection = options.connection;

	if (connection) {
		return normalizeConnectionName(connection);
	}

	const normalized = (options.url ?? '').trim().toLowerCase();

	if (
		normalized.startsWith('postgres://') ||
		normalized.startsWith('postgresql://') ||
		normalized.startsWith('postgres:')
	) {
		return 'pgsql';
	}

	if (normalized.startsWith('sqlite:')) {
		throw new Error(`Unsupported database URL scheme sqlite:. ${SQLITE_REMOVED}`);
	}

	throw new Error('An explicit database connection or supported database URL is required.');
}

export type { DatabaseDriver, ResolveDatabaseDriverOptions };
export { resolveDatabaseDriver };
