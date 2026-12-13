import type { SQL } from 'bun';

import type { DatabaseConfig } from '../../config/database';
import { createNativePostgresPool } from '../../core/database/postgresNative';

type DatabaseConnection = InstanceType<typeof SQL>;

function createDatabaseConnection(config: DatabaseConfig): DatabaseConnection {
	if (!config.url.trim()) {
		throw new Error(
			'DATABASE_URL is not configured. Set DATABASE_URL before starting the app or running integration tests.',
		);
	}

	return createNativePostgresPool({
		url: config.url,
		max: config.poolMax,
		idleTimeout: config.idleTimeoutSeconds,
		maxLifetime: config.maxLifetimeSeconds,
		connectionTimeout: config.connectionTimeoutSeconds,
	});
}

export type { DatabaseConnection };
export { createDatabaseConnection };
