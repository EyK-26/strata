import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';

import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import type { Application } from '#core/contracts/application';
import { createDatabaseBindings } from '#core/database/bindings';
import { createApplication } from '#core/runtime/application';

import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { ServiceContainer } from '../../src/core/contracts/container';
import { healthRoutes } from '../helpers/healthRoutes';
import {
	createIsolatedPostgres,
	isolatedConnection,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
} from '../helpers/isolatedPostgres';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { runtimeSettings } from '../helpers/runtimeSettings';
import { createMockDependencies as createBaseDependencies } from '../unit/testHelpers';

let databaseFailure: Error | undefined;

/** The database the probes ping: one isolated PostgreSQL database for this file. */
let database: Application | undefined;

beforeAll(async () => {
	const isolated = await createIsolatedPostgres('health');

	database = createApplication({
		providers: [isolatedPostgresProvider(isolated)],
		services: createDatabaseBindings({
			main: isolatedConnection(isolated),
		}),
	});
	await startIsolatedPostgresApplication(database, [isolated]);
});

afterAll(async () => {
	await database?.stop();
});

function createMockDependencies(
	container: Parameters<typeof createBaseDependencies>[0],
	cache?: Parameters<typeof createBaseDependencies>[1],
): ReturnType<typeof createBaseDependencies> {
	if (!database) {
		throw new Error('The health test database is not started.');
	}

	const actual = createBaseDependencies(
		container,
		cache,
		undefined,
		createPersistenceInvocation(database),
	);

	const failure = databaseFailure;

	return {
		...actual,
		invoke: (envelope, work) =>
			actual.invoke(envelope, (ports) => {
				const execute: typeof ports.database.execute = (statement) => {
					return failure ? Promise.reject(failure) : ports.database.execute(statement);
				};

				return work({ ...ports, database: Object.freeze({ ...ports.database, execute }) });
			}),
	};
}

const previousAppDebug = process.env.APP_DEBUG;

describe('createHealthRoutes', () => {
	afterEach(() => {
		databaseFailure = undefined;
		restoreEnvVar('APP_DEBUG', previousAppDebug);
	});

	test('/ready does not use ambient probe settings when no owner config is registered', async () => {
		const previousRedisUrl = process.env.REDIS_URL;

		process.env.APP_DEBUG = 'true';
		process.env.REDIS_URL = 'redis://127.0.0.1:1';
		try {
			const routes = healthRoutes(createMockDependencies(new ServiceContainer()));

			const response = await routes['/ready']();

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ status: 'ready' });
		} finally {
			restoreEnvVar('REDIS_URL', previousRedisUrl);
		}
	});

	test('/health pings the dependencies through the invocation of the application', async () => {
		const routes = healthRoutes(createMockDependencies(new ServiceContainer()));

		const response = await routes['/health']();

		expect(response.status).toBe(200);
		expect(await response.text()).toBe('ok');
		databaseFailure = new Error('the database is gone');
		const failed = await healthRoutes(createMockDependencies(new ServiceContainer()))['/health']();

		expect(failed.status).toBe(503);
	});

	test('/ready omits check names unless APP_DEBUG is true', async () => {
		process.env.APP_DEBUG = 'false';
		const routes = healthRoutes(
			createMockDependencies(
				new ServiceContainer(),
				new CacheRepository(new SimpleCache(60_000, 20)),
			),
		);

		const response = await routes['/ready']();

		expect(await response.json()).toEqual({ status: 'ready' });
		expect(response.status).toBe(200);
	});

	test('returns readiness details from /ready', async () => {
		process.env.APP_DEBUG = 'true';

		const container = new ServiceContainer();

		const config = runtimeSettings();

		config.debug = true;
		config.redisUrl = process.env.REDIS_URL ?? '';
		container.set(APPLICATION_SETTINGS, config);

		const routes = healthRoutes(
			createMockDependencies(container, new CacheRepository(new SimpleCache(60_000, 20))),
		);

		const response = await routes['/ready']();

		const body = (await response.json()) as {
			status: string;
			checks: Record<string, string>;
		};

		expect(body.checks.database).toBe('ok');
		const redisStatus = body.checks.redis;

		if (!redisStatus) {
			throw new Error('Expected redis readiness check.');
		}

		expect(['ok', 'skipped', 'error']).toContain(redisStatus);
		expect([200, 503]).toContain(response.status);
	});
});

describe('schema/container health probes', () => {
	afterEach(() => {
		databaseFailure = undefined;
	});
	const dependencies = () => {
		const container = new ServiceContainer();

		const config = runtimeSettings();

		config.debug = true;
		config.redisUrl = '';
		container.set(APPLICATION_SETTINGS, config);

		return createMockDependencies(container, new CacheRepository(new SimpleCache(60_000, 20)));
	};

	test('the text probe reports only readiness and never caches', async () => {
		const routes = healthRoutes(dependencies(), { schemaCheck: async () => true });

		const response = await routes['/health'](new Request('http://unknown.invalid/health'));

		expect(response.status).toBe(200);
		expect(await response.text()).toBe('ok');
		expect(response.headers.get('cache-control')).toBe('no-store');
	});
	test('missing schema and schema errors are sanitized as 503', async () => {
		for (const schemaCheck of [
			async () => false,
			async () => {
				throw new Error('private SQL details');
			},
		]) {
			const response = await healthRoutes(dependencies(), {
				schemaCheck,
			})['/health']();

			expect(response.status).toBe(503);
			expect(await response.text()).toBe('degraded');
		}
	});
	test('unavailable Redis cannot report a healthy text probe', async () => {
		const container = new ServiceContainer();

		const config = runtimeSettings();

		config.debug = true;
		config.redisUrl = 'redis://127.0.0.1:1';
		container.set(APPLICATION_SETTINGS, config);
		const deps = createMockDependencies(
			container,
			new CacheRepository(new SimpleCache(60_000, 20)),
		);

		const response = await healthRoutes(deps, {
			schemaCheck: async () => true,
		})['/health']();

		expect(response.status).toBe(503);
		expect(await response.text()).toBe('degraded');
	});
	test('database failure does not become a successful schema probe', async () => {
		databaseFailure = new Error('private database error');
		const response = await healthRoutes(dependencies(), {
			schemaCheck: async () => true,
		})['/health']();

		expect(response.status).toBe(503);
		expect(await response.text()).toBe('degraded');
	});
});

test("readiness details follow each owner's captured debug config despite conflicting host settings", async () => {
	const saved = process.env.APP_DEBUG;

	const make = (debug: boolean) => {
		const config = runtimeSettings();

		config.debug = debug;
		config.redisUrl = '';
		const container = new ServiceContainer();

		container.set(APPLICATION_SETTINGS, config);

		return {
			config,
			routes: healthRoutes(createMockDependencies(container)),
		};
	};

	try {
		process.env.APP_DEBUG = 'true';
		const quiet = make(false);

		process.env.APP_DEBUG = 'false';
		const verbose = make(true);

		quiet.config.debug = true;
		verbose.config.debug = false;
		for (const debug of ['true', 'false']) {
			process.env.APP_DEBUG = debug;
			expect(await (await quiet.routes['/ready']()).json()).toEqual({ status: 'ready' });
			expect(await (await verbose.routes['/ready']()).json()).toEqual({
				status: 'ready',
				checks: { database: 'ok', redis: 'skipped' },
			});
		}
	} finally {
		restoreEnvVar('APP_DEBUG', saved);
	}
});
