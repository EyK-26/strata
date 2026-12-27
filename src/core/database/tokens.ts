import { createServiceToken } from '../contracts/token';

import type { DatabaseManager } from './manager';
import type { DatabasePoolMetrics, DatabaseSession } from './session';

/** Canonical execution session; constructors and business code receive its narrow value. */
const DATABASE_SESSION_TOKEN = createServiceToken<DatabaseSession>('core.database.session');

/** Internal application assembly; callers never use it as an execution facade. */
const DATABASE_MANAGER_TOKEN = createServiceToken<DatabaseManager>('core.database.manager');

/** The manager of the isolated connection; declared only by a definition that has one. */
const ISOLATED_DATABASE_MANAGER_TOKEN = createServiceToken<DatabaseManager>(
	'core.database.isolated.manager',
);

/** Read-only observations of this application's configured framework pools; no SQL authority. */
const DATABASE_POOL_METRICS_TOKEN = createServiceToken<DatabasePoolMetrics>(
	'core.database.poolMetrics',
);

export {
	DATABASE_MANAGER_TOKEN,
	DATABASE_POOL_METRICS_TOKEN,
	DATABASE_SESSION_TOKEN,
	ISOLATED_DATABASE_MANAGER_TOKEN,
};
