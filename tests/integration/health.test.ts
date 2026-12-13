import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';

import { CORE_CONFIG_TOKEN, REDIS_URL_CONFIG_KEY } from '@getstrata/bootstrap/config';
import { ConfigStore, ServiceContainer } from '@getstrata/bootstrap/contracts';
import {
	checkDatabase,
	createHealthRoutes as buildHealthRoutes,
} from '@getstrata/bootstrap/health';
import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import type { Application } from '@getstrata/core/contracts/application';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { createApplication } from '@getstrata/core/runtime/application';

import {
	createIsolatedPostgres,
	isolatedConnection,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
} from '../helpers/isolatedPostgres';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { createMockDependencies as createBaseDependencies } from '../unit/testHelpers';

const healthRoutes = new Set<ReturnType<typeof buildHealthRoutes>>();

function createHealthRoutes(...args: Parameters<typeof buildHealthRoutes>) {
	const routes = buildHealthRoutes(...args);

	healthRoutes.add(routes);

	return routes;
}

afterEach(async () => {
	await Promise.all([...healthRoutes].map((routes) => routes.close()));
	healthRoutes.clear();
});

let queryLog: string[] | undefined;

let databaseFailure: Error | undefined;

/** The database the probes ping: one isolated PostgreSQL database for this file. */
let database: Application | undefined;

beforeAll(async () => {
	const isolated = await createIsolatedPostgres('health');

	database = createApplication({
		providers: [isolatedPostgresProvider(isolated)],
		services: createDatabaseBindings({
			default: 'main',
			connections: { main: isolatedConnection(isolated) },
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
		createPersistenceInvocation(database, 'main'),
	);

	const log = queryLog;

	const failure = databaseFailure;

	return {
		...actual,
		invoke: (envelope, work) =>
			actual.invoke(envelope, (ports) => {
				const execute: typeof ports.database.execute = (statement) => {
					log?.push(statement.text);

					return failure ? Promise.reject(failure) : ports.database.execute(statement);
				};

				return work({ ...ports, database: Object.freeze({ ...ports.database, execute }) });
			}),
	};
}

const previousAppDebug = process.env.APP_DEBUG;

describe('createHealthRoutes', () => {
	afterEach(() => {
		queryLog = undefined;
		databaseFailure = undefined;
		restoreEnvVar('APP_DEBUG', previousAppDebug);
	});

	test('/ready does not use ambient probe settings when no owner config is registered', async () => {
		const previousRedisUrl = process.env.REDIS_URL;

		process.env.APP_DEBUG = 'true';
		process.env.REDIS_URL = 'redis://127.0.0.1:1';
		try {
			const routes = createHealthRoutes(createMockDependencies(new ServiceContainer()));

			const response = await routes['/ready']();

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ status: 'ready' });
		} finally {
			restoreEnvVar('REDIS_URL', previousRedisUrl);
		}
	});

	test('returns ok from /health without touching dependencies', async () => {
		const routes = createHealthRoutes(
			createMockDependencies(
				new ServiceContainer(),
				new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
			),
		);

		const response = await routes['/health']();

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: 'ok' });
	});

	test('pings the explicitly selected canonical database from checkDatabase', async () => {
		const queries: string[] = [];

		queryLog = queries;

		expect(await checkDatabase(createMockDependencies(new ServiceContainer()).invoke)).toBe(true);
		expect(queries).toEqual(['SELECT 1']);
	});

	test('createHealthRoutes /ready uses its explicit canonical invocation', async () => {
		process.env.APP_DEBUG = 'true';
		const queries: string[] = [];

		queryLog = queries;

		const container = new ServiceContainer();

		const config = new ConfigStore();

		config.set('app.debug', true);
		config.set(REDIS_URL_CONFIG_KEY, '');
		container.set(CORE_CONFIG_TOKEN, config);

		const routes = createHealthRoutes(
			createMockDependencies(
				container,
				new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
			),
			{ extra: { app: 'sibling' } },
		);

		const response = await routes['/ready']();

		const body = (await response.json()) as {
			status: string;
			checks: Record<string, string>;
			app?: string;
		};

		expect(queries).toContain('SELECT 1');
		expect(body.checks.database).toBe('ok');
		expect(body.app).toBe('sibling');
		expect(body.status).toBe('ready');
		expect(response.status).toBe(200);
	});

	test('pingOnHealth includes database checks on /health', async () => {
		const routes = createHealthRoutes(
			createMockDependencies(
				new ServiceContainer(),
				new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
			),
			{ pingOnHealth: true },
		);

		const response = await routes['/health']();

		const body = (await response.json()) as { status: string; checks: Record<string, string> };

		expect(response.status).toBe(200);
		expect(body.status).toBe('ok');
		expect(body.checks.database).toBe('ok');
	});

	test('/ready omits check names unless APP_DEBUG is true', async () => {
		process.env.APP_DEBUG = 'false';
		const routes = createHealthRoutes(
			createMockDependencies(
				new ServiceContainer(),
				new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
			),
			{ extra: { app: 'hidden' } },
		);

		const response = await routes['/ready']();

		expect(await response.json()).toEqual({ status: 'ready' });
		expect(response.status).toBe(200);
	});

	test('returns readiness details from /ready', async () => {
		process.env.APP_DEBUG = 'true';

		const container = new ServiceContainer();

		const config = new ConfigStore();

		config.set('app.debug', true);
		config.set(REDIS_URL_CONFIG_KEY, process.env.REDIS_URL ?? '');
		container.set(CORE_CONFIG_TOKEN, config);

		const routes = createHealthRoutes(
			createMockDependencies(
				container,
				new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
			),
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
		queryLog = undefined;
		databaseFailure = undefined;
	});
	const dependencies = () => {
		const container = new ServiceContainer();

		const config = new ConfigStore();

		config.set('app.debug', true);
		config.set(REDIS_URL_CONFIG_KEY, '');
		container.set(CORE_CONFIG_TOKEN, config);

		return createMockDependencies(
			container,
			new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
		);
	};

	test('text probe reports only readiness, ignores extra data and never caches', async () => {
		const routes = createHealthRoutes(dependencies(), {
			pingOnHealth: true,
			healthFormat: 'text',
			schemaCheck: async () => true,
			extra: () => {
				throw new Error('Private data must not be evaluated');
			},
		});

		const response = await routes['/health'](new Request('http://unknown.invalid/health'));

		expect(response.status).toBe(200);
		expect(await response.text()).toBe('ok');
		expect(response.headers.get('cache-control')).toBe('no-store');
		const rejected = await routes['/health'](
			new Request('http://localhost/health', { method: 'POST' }),
		);

		expect(rejected.status).toBe(405);
		expect(rejected.headers.get('allow')).toBe('GET, HEAD');
	});
	test('missing schema and schema errors are sanitized as 503', async () => {
		for (const schemaCheck of [
			async () => false,
			async () => {
				throw new Error('private SQL details');
			},
		]) {
			const response = await createHealthRoutes(dependencies(), {
				pingOnHealth: true,
				healthFormat: 'text',
				schemaCheck,
			})['/health']();

			expect(response.status).toBe(503);
			expect(await response.text()).toBe('degraded');
		}
	});
	test('unavailable Redis cannot report a healthy text probe', async () => {
		const container = new ServiceContainer();

		const config = new ConfigStore();

		config.set('app.debug', true);
		config.set(REDIS_URL_CONFIG_KEY, 'redis://127.0.0.1:1');
		container.set(CORE_CONFIG_TOKEN, config);
		const deps = createMockDependencies(
			container,
			new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
		);

		const response = await createHealthRoutes(deps, {
			pingOnHealth: true,
			healthFormat: 'text',
			schemaCheck: async () => true,
		})['/health']();

		expect(response.status).toBe(503);
		expect(await response.text()).toBe('degraded');
	});
	test('database failure does not become a successful schema probe', async () => {
		databaseFailure = new Error('private database error');
		const response = await createHealthRoutes(dependencies(), {
			pingOnHealth: true,
			healthFormat: 'text',
			schemaCheck: async () => true,
		})['/health']();

		expect(response.status).toBe(503);
		expect(await response.text()).toBe('degraded');
	});
});

test("readiness details follow each owner's captured debug config despite conflicting host settings", async () => {
	const saved = process.env.APP_DEBUG;

	const make = (debug: boolean) => {
		const config = new ConfigStore();

		config.set('app.debug', debug);
		config.set(REDIS_URL_CONFIG_KEY, '');
		const container = new ServiceContainer();

		container.set(CORE_CONFIG_TOKEN, config);

		return {
			config,
			routes: createHealthRoutes(createMockDependencies(container), {
				extra: { ownerDetail: 'private' },
			}),
		};
	};

	try {
		process.env.APP_DEBUG = 'true';
		const quiet = make(false);

		process.env.APP_DEBUG = 'false';
		const verbose = make(true);

		quiet.config.set('app.debug', true);
		verbose.config.set('app.debug', false);
		for (const debug of ['true', 'false']) {
			process.env.APP_DEBUG = debug;
			expect(await (await quiet.routes['/ready']()).json()).toEqual({ status: 'ready' });
			expect(await (await verbose.routes['/ready']()).json()).toEqual({
				status: 'ready',
				checks: { database: 'ok', redis: 'skipped' },
				ownerDetail: 'private',
			});
		}
	} finally {
		restoreEnvVar('APP_DEBUG', saved);
	}
});
