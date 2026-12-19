import type { JobRegistry } from '@getstrata/core/queue/jobRegistry';

import { jobDiscoveryState } from '#strata-job-discovery';

import { connectionIdentity } from './operationsDatabase';

/** Forget discovery caches for this registry between isolated tests. */
function resetDiscoverJobsForTests(registry: JobRegistry): void {
	jobDiscoveryState(registry).loads = new Map();
	jobDiscoveryState(registry).registered = new Map();
}

export { resetDiscoverJobsForTests };

export type {
	ActingAsOptions,
	TestApplication,
	TestApp,
	TestClient,
	TestClientOptions,
} from './testing/httpClient';
export { createTestApp, createTestClient } from './testing/httpClient';
export type { RouteRequestHandler } from './testing/routeHandler';
export { routeHandler } from './testing/routeHandler';

/** Compare server and database independently of credentials and URL spelling. */
export function assertTestDatabaseTargets(
	input: Readonly<Record<string, string | undefined>>,
	runtime: string,
	...related: (string | undefined)[]
): void {
	const { target } = connectionIdentity(runtime);

	for (const url of related) {
		if (url && connectionIdentity(url).target !== target) {
			throw new Error('All TEST_* connections must target the same test database.');
		}
	}

	for (const key of [
		'DATABASE_URL',
		'APP_DATABASE_URL',
		'MIGRATION_DATABASE_URL',
		'OPERATIONS_DATABASE_URL',
	]) {
		const url = input[key]?.trim();

		if (url && connectionIdentity(url).target === target) {
			throw new Error(`The test database must be separate from ${key}.`);
		}
	}
}

/** Require explicit test connections. Never reuse the runtime, migration or operations DSN. */
export function testEnvironment(
	input: Readonly<Record<string, string | undefined>>,
	options: { rls: boolean },
) {
	const database = input.TEST_DATABASE_URL?.trim();

	const operations = options.rls ? input.TEST_OPERATIONS_DATABASE_URL?.trim() : undefined;

	if (!database || (options.rls && !operations)) {
		return undefined;
	}

	assertTestDatabaseTargets(input, database, operations);

	return Object.freeze({
		...input,
		APP_ENV: 'test',
		APP_URL: 'http://test.local',
		AUTH_DEV_HEADERS: 'false',
		DATABASE_URL: database,
		APP_DATABASE_URL: database,
		MIGRATION_DATABASE_URL: undefined,
		OPERATIONS_DATABASE_URL: operations,
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		MAIL_DRIVER: 'log',
		REDIS_URL: '',
	});
}
