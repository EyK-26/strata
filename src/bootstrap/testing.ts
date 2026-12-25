import type { ServiceDeclaration } from '@getstrata/core/contracts/services';
import type { MailDriver } from '@getstrata/core/mail/mailer';

import type { CommandBootstrappedApp } from './application/compose';
import { type ApplicationDefinition, buildApplication } from './application/definition';
import { assertSeparateTestRedis, assertTestDatabaseTargets } from './testDatabase';
import { ownTestApp, type TestApp } from './testing/httpClient';

export { assertTestDatabaseTargets };

export type {
	ActingAsOptions,
	TestApplication,
	TestApp,
	TestClient,
	TestClientOptions,
} from './testing/httpClient';
export { createTestClient } from './testing/httpClient';
export type { RouteRequestHandler } from './testing/routeHandler';
export { routeHandler } from './testing/routeHandler';
export type { TestAccount, TestAccountOptions, TestFixtures } from './testing/fixtures';
export { createMailRecorder, type RecordedMail } from './testing/mail';
export { runTestSchedule } from './testing/schedule';

/** What a test database and its services need to know about the application. */
type TestedApplication = { readonly tenancy?: 'rls' };

/**
 * Require explicit test connections. Never reuse the runtime, migration or operations DSN.
 * CACHE_DRIVER=redis and QUEUE_DRIVER=redis need a Redis of their own, on TEST_REDIS_URL.
 */
export function testEnvironment(
	input: Readonly<Record<string, string | undefined>>,
	app: TestedApplication,
) {
	const rls = app.tenancy === 'rls';

	const database = input.TEST_DATABASE_URL?.trim();

	const operations = rls ? input.TEST_OPERATIONS_DATABASE_URL?.trim() : undefined;

	if (!database || (rls && !operations)) {
		return undefined;
	}

	assertTestDatabaseTargets(input, database, input.TEST_MIGRATION_DATABASE_URL?.trim(), operations);

	const redis = input.TEST_REDIS_URL?.trim() ?? '';

	const cache = input.CACHE_DRIVER === 'redis';

	const queue = input.QUEUE_DRIVER === 'redis';

	if (cache || queue) {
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
		CACHE_DRIVER: cache ? 'redis' : 'array',
		QUEUE_DRIVER: queue ? 'redis' : 'sync',
		MAIL_DRIVER: 'log',
		REDIS_URL: cache || queue ? redis : '',
		...(cache || queue ? { APP_KEY_PREFIX: `test-${crypto.randomUUID()}` } : {}),
	});
}

/** Reset a dedicated disposable test database before boot, or after all of its apps have stopped. */
export async function resetTestDatabase(
	app: ApplicationDefinition,
	input: Readonly<Record<string, string | undefined>>,
	options: { readonly root?: string } = {},
): Promise<void> {
	const selected = testEnvironment(input, app);

	const migration = input.TEST_MIGRATION_DATABASE_URL?.trim();

	if (!selected || !migration) {
		throw new Error(
			'Test reset needs TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL, plus TEST_OPERATIONS_DATABASE_URL for RLS.',
		);
	}

	const { migrations } = await buildApplication(app, options);

	await migrations.fresh(Object.freeze({ ...selected, MIGRATION_DATABASE_URL: migration }));
}

export interface TestAppOptions {
	/** What `testEnvironment` returned. */
	readonly environment: Readonly<Record<string, string | undefined>>;
	/** Replace a registered service by its token. */
	readonly services?: readonly ServiceDeclaration[];
	readonly mail?: MailDriver;
	readonly origin?: string;
	readonly root?: string;
}

/** Boot the application for HTTP tests, with test tools and without migrating or listening. */
export async function createTestApp(
	app: ApplicationDefinition,
	options: TestAppOptions,
): Promise<TestApp<CommandBootstrappedApp>> {
	const { environment, services, mail, origin, root } = options;

	const application = await buildApplication(app, { root, environment });

	return ownTestApp({
		environment,
		origin,
		start: (environment) => application.boot({ environment, testing: { services, mail } }),
	});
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
