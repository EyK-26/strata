import type { JobRegistry } from '@getstrata/core/queue/jobRegistry';

import { jobDiscoveryState } from '#strata-job-discovery';

import type { MigrationCommands } from './migrationCommands';
import { assertSeparateTestRedis, assertTestDatabaseTargets } from './testDatabase';

export { assertTestDatabaseTargets };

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
export type { TestAccount, TestAccountOptions, TestFixtures } from './testing/fixtures';
export { createMailRecorder, type RecordedMail } from './testing/mail';
export { runTestSchedule } from './testing/schedule';

/** Require explicit test connections. Never reuse the runtime, migration or operations DSN. */
export function testEnvironment(
	input: Readonly<Record<string, string | undefined>>,
	options: { rls: boolean; redis?: { readonly cache?: boolean; readonly queue?: boolean } },
) {
	const database = input.TEST_DATABASE_URL?.trim();

	const operations = options.rls ? input.TEST_OPERATIONS_DATABASE_URL?.trim() : undefined;

	if (!database || (options.rls && !operations)) {
		return undefined;
	}

	assertTestDatabaseTargets(input, database, input.TEST_MIGRATION_DATABASE_URL?.trim(), operations);

	const useRedis = options.redis?.cache || options.redis?.queue;

	const redis = useRedis ? input.TEST_REDIS_URL?.trim() : '';

	if (useRedis) {
		if (!redis) {
			throw new Error('Redis integration tests require a disposable TEST_REDIS_URL.');
		}

		assertSeparateTestRedis(redis, input.REDIS_URL);
	}

	return Object.freeze({
		...input,
		APP_ENV: 'test',
		NODE_ENV: 'test',
		APP_URL: 'http://test.local',
		AUTH_DEV_HEADERS: 'false',
		TENANT_DEV_HEADERS: 'false',
		LOG_LEVEL: input.LOG_LEVEL?.trim() || 'warn',
		DATABASE_URL: database,
		APP_DATABASE_URL: database,
		MIGRATION_DATABASE_URL: undefined,
		OPERATIONS_DATABASE_URL: operations,
		CACHE_DRIVER: options.redis?.cache ? 'redis' : 'array',
		QUEUE_DRIVER: options.redis?.queue ? 'redis' : 'sync',
		MAIL_DRIVER: 'log',
		REDIS_URL: redis,
		...(useRedis ? { APP_KEY_PREFIX: `test-${crypto.randomUUID()}` } : {}),
	});
}

/** Reset a dedicated disposable test database before boot, or after all of its apps have stopped. */
export async function resetTestDatabase(
	migrations: Pick<MigrationCommands, 'fresh'>,
	input: Readonly<Record<string, string | undefined>>,
	options: { rls: boolean },
): Promise<void> {
	const selected = testEnvironment(input, options);

	const migration = input.TEST_MIGRATION_DATABASE_URL?.trim();

	if (!selected || !migration) {
		throw new Error(
			'Test reset needs TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL, plus TEST_OPERATIONS_DATABASE_URL for RLS.',
		);
	}

	await migrations.fresh(Object.freeze({ ...selected, MIGRATION_DATABASE_URL: migration }));
}

export {
	assertResponse,
	assertDatabaseCount,
	assertDatabaseEmpty,
	assertDatabaseHas,
	assertDatabaseMissing,
	assertModelExists,
	assertModelMissing,
	assertSoftDeleted,
} from './testing/assertions';
export { fakeEvents, fakeMail, fakeQueue, fakeStorage } from './testing/fakes';
