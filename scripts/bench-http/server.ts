// Run from the temporary consumer directory against each checkout's built packages.
import assert from 'node:assert/strict';

import { buildModuleRoutes } from '@getstrata/bootstrap/buildModuleRoutes';
import { APPLICATION_SETTINGS } from '@getstrata/bootstrap/config';
import type { HttpPersistenceOptions } from '@getstrata/bootstrap/persistenceContracts';
import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import { defineRoutes, get, post } from '@getstrata/bootstrap/routes';
import { createWebServer } from '@getstrata/bootstrap/web/server';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import { CORE_LOGGER_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { DATABASE_POOL_METRICS_TOKEN } from '@getstrata/core/database/tokens';
import { Logger } from '@getstrata/core/logging/logger';
import { createApplication } from '@getstrata/core/runtime/application';
import { createStorageDriver, StorageManager } from '@getstrata/core/storage/storage';

// The installed package and its private composition token must come from the same build.
const internal = new URL(
	'../internal/ownedHttpRoute.js',
	import.meta.resolve('@getstrata/bootstrap/routes'),
);

const { HTTP_PERSISTENCE_OPTIONS } = await import(internal.href);

const values = new Map<object, unknown>();

// The route compiler reads by token; nothing else of a boot takes part.
const container = {
	set: (token: object, value: unknown) => void values.set(token, value),
	has: (token: object) => values.has(token),
	resolve: <T>(token: object) => values.get(token) as T,
};

const logger = new Logger('benchmark', { level: 'error' });

container.set(APPLICATION_SETTINGS, {
	redisUrl: '',
	debug: false,
	appUrl: 'https://bench.example',
	apiPrefix: '/api/v1',
});
container.set(CORE_LOGGER_TOKEN, logger);
const options: HttpPersistenceOptions = {
	metadata: Object.assign(
		(): never => {
			throw new Error('Unexpected credential lookup');
		},
		{ standardCredentials: true as const },
	),
	tenancy: 'none',
	production: true,
	allowTenantDevHeaders: false,
	responsePolicy: {
		rateLimitPerMinute: 10_000_000,
		securityHeaders: { production: true, frontendMode: 'api' },
	},
};

container.set(HTTP_PERSISTENCE_OPTIONS, options);
const owner = createApplication({
	providers: [],
	services: createDatabaseBindings({
		default: 'main',
		connections: { main: { url: 'postgres://strata@127.0.0.1:1/unopened_test' } },
	}),
});

await owner.start();
const dependencies = {
	container,
	invoke: createPersistenceInvocation(owner, 'main'),
	cache: new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 32))),
	storage: new StorageManager(createStorageDriver({ driver: 'local', rootDirectory: 'storage' })),
};

const hello = () => Response.json({ ok: true });

async function echo(request: Request) {
	const input: unknown = await request.json();

	if (
		input &&
		typeof input === 'object' &&
		'id' in input &&
		typeof input.id === 'number' &&
		Number.isSafeInteger(input.id) &&
		input.id > 0 &&
		'name' in input &&
		typeof input.name === 'string' &&
		input.name.length > 0 &&
		input.name.length <= 40
	) {
		return Response.json({ id: input.id, name: input.name });
	}

	return Response.json({ error: 'invalid' }, { status: 422 });
}

const server = createWebServer({
	port: 0,
	native: { hostname: '127.0.0.1' },
	logger,
	env: { APP_ENV: 'production', FRONTEND_MODE: 'api', APP_URL: 'https://bench.example' },
	routes: buildModuleRoutes(dependencies, {
		modules: [
			{
				name: 'application',
				routes: defineRoutes({
					hello: get('/business', hello),
					item: get('/business/:id', ({ params }) => Response.json({ id: params.id })),
					// Anonymous validation workload only. No user or session state is changed.
					echo: post('/echo', ({ request }) => echo(request), { csrf: 'exempt' }),
				}),
			},
		],
	}),
});

console.log(server.port);
for await (const line of console) {
	if (line === 'stop') {
		break;
	}

	assert.equal(line, 'usage');
	const usage = process.cpuUsage();

	console.log(usage.user + usage.system);
}

await server.stop(true);
await owner.run((scope) => {
	const pool = scope.resolve(DATABASE_POOL_METRICS_TOKEN).snapshot()[0];

	assert(pool);
	for (const count of [pool.inflight, pool.waiting, pool.nativeUnsettled]) {
		assert.equal(count, 0);
	}

	for (const entry of pool.acquisitions) {
		assert.equal(entry.count, 0);
	}
});
assert.equal((await owner.stop()).successful, true);
process.exit(0);
