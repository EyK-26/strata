// Run from a temporary directory inside a checkout, against its sources.
import assert from 'node:assert/strict';

import { buildModuleRoutes } from '#bootstrap/buildModuleRoutes';
import { APPLICATION_SETTINGS } from '#bootstrap/config';
import { createHttpKernel } from '#bootstrap/httpKernel';
import { HTTP_PERSISTENCE_OPTIONS } from '#bootstrap/httpPersistence';
import { resolveHttpResponsePolicy } from '#bootstrap/httpResponsePolicy';
import type { HttpPersistenceOptions } from '#bootstrap/persistenceContracts';
import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { compileRoutes } from '#bootstrap/routeCompiler';
import { defineRoutes, get, post } from '#bootstrap/routes';
import { openWebServer } from '#bootstrap/web/server';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import {
	CORE_HTTP_METRICS_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	LOGGER_TOKEN,
} from '#core/contracts/serviceTokens';
import { createDatabaseBindings } from '#core/database/bindings';
import { DATABASE_POOL_METRICS_TOKEN } from '#core/database/tokens';
import { createMemoryThrottleStore } from '#core/http/memoryThrottleMiddleware';
import { Logger } from '#core/logging/logger';
import { PrometheusRegistry } from '#core/metrics/prometheus';
import { createApplication } from '#core/runtime/application';
import { createStorageDriver, StorageManager } from '#core/storage/storage';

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
});
container.set(LOGGER_TOKEN, logger);
container.set(CORE_HTTP_METRICS_TOKEN, new PrometheusRegistry());

const throttles = createMemoryThrottleStore();

container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, { closed: false, resolve: () => throttles });

const policy = resolveHttpResponsePolicy({
	APP_ENV: 'production',
	FRONTEND_MODE: 'api',
	APP_URL: 'https://bench.example',
});

const options: HttpPersistenceOptions = {
	metadata: Object.assign(
		(): never => {
			throw new Error('Unexpected credential lookup');
		},
		{ standardCredentials: true as const },
	),
	workspaces: false,
	production: true,
	allowWorkspaceDevHeaders: false,
	features: {
		emailVerificationRequired: false,
		viewsEnabled: false,
		etagEnabled: true,
		sessionEnabled: true,
		tokenEnabled: true,
		basicEnabled: false,
	},
	responsePolicy: { ...policy, rateLimitPerMinute: 10_000_000 },
};

container.set(HTTP_PERSISTENCE_OPTIONS, options);
const owner = createApplication({
	providers: [],
	services: createDatabaseBindings({
		main: { url: 'postgres://strata@127.0.0.1:1/unopened_test' },
	}),
});

await owner.start();
const dependencies = {
	container,
	invoke: createPersistenceInvocation(owner),
	cache: new CacheRepository(new SimpleCache(60_000, 32)),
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

const { server } = openWebServer({
	port: 0,
	hostname: '127.0.0.1',
	logger,
	policy,
	routes: compileRoutes(
		buildModuleRoutes(dependencies, {
			kernel: createHttpKernel(dependencies),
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
	),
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
