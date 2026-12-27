import { heapStats } from 'bun:jsc';
/**
 * Counts what one request costs in the kernel, from the transport entry to the Response.
 * Run it with `BUN_JSC_useJIT=0 BUN_JSC_useGC=0`: without tiering and collection every
 * allocation stays countable, so the numbers repeat exactly.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { HTTP_PERSISTENCE_OPTIONS } from '#bootstrap/httpPersistence';
import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { defineRoutes, get, post } from '#bootstrap/routes';
import { convertAppRoutesToBunRoutes } from '#bootstrap/web/server';
import { authenticatedAuth } from '#core/auth/authOutcome';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import { SimpleCacheStore } from '#core/cache/simpleCacheStore';
import { CORE_HTTP_THROTTLE_STORE_TOKEN, LOGGER_TOKEN } from '#core/contracts/serviceTokens';
import { createDatabaseBindings } from '#core/database/bindings';
import { DATABASE_POOL_METRICS_TOKEN } from '#core/database/tokens';
import { FormRequest } from '#core/http/formRequest';
import { NO_PROXY_TRUST } from '#core/http/proxyTrust';
import { Logger } from '#core/logging/logger';
import { createApplication } from '#core/runtime/application';
import { createStorageDriver, StorageManager } from '#core/storage/storage';
import { rule } from '#core/validation/rules';

import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import { moduleRoutes } from '../helpers/compileRoutes';
import { runtimeSettings } from '../helpers/runtimeSettings';
import { sharedThrottles } from '../helpers/sharedThrottles';

const REQUESTS = 100;

let storeRuns = 0;

const run = AsyncLocalStorage.prototype.run;

Object.defineProperty(AsyncLocalStorage.prototype, 'run', {
	value: function (this: AsyncLocalStorage<unknown>, ...args: unknown[]) {
		storeRuns++;

		return Reflect.apply(run, this, args);
	},
});

const container = new ServiceContainer();

const logger = new Logger('probe', { level: 'error' });

const application = createApplication({
	providers: [],
	services: createDatabaseBindings({
		main: { url: 'postgres://probe@127.0.0.1:1/unopened_test' },
	}),
});

await application.start();

const config = runtimeSettings();

config.appUrl = 'https://probe.example';
container.set(APPLICATION_SETTINGS, config);
container.set(LOGGER_TOKEN, logger);
container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, sharedThrottles());
container.set(HTTP_PERSISTENCE_OPTIONS, {
	// Only the signed-in workload presents a credential, so only it reaches this.
	metadata: Object.assign(
		() => ({
			authenticate: async () =>
				authenticatedAuth({ id: 21, isActive: true, authVersion: 0 }, 'session'),
			memberships: async () => [],
			workspaceAbilities: () => [],
			tenant: async (id: number) => ({ id, slug: 'fixture' }),
		}),
		{ standardCredentials: true as const },
	),
	tenancy: 'none',
	production: true,
	allowTenantDevHeaders: false,
	responsePolicy: {
		rateLimitPerMinute: 10_000_000,
		securityHeaders: { production: true, frontendMode: 'api' },
	},
});

const dependencies = {
	container,
	invoke: createPersistenceInvocation(application),
	cache: new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 32))),
	storage: new StorageManager(createStorageDriver({ driver: 'local', rootDirectory: 'storage' })),
};

const kernel = createHttpKernel(dependencies);

class Named extends FormRequest.rules({ name: [rule.required(), rule.string()] }) {}

const hello = () => Response.json({ ok: true });

const echo = async (request: Request) => Response.json(await request.json());

const routes = convertAppRoutesToBunRoutes(
	{
		'/business': { GET: kernel.route(hello) },
		'/echo': { POST: kernel.route(echo, { csrf: 'exempt' }) },
		'/validated': {
			POST: kernel.route(
				async (request: Request) => Response.json(await new Named().validate(request)),
				{ csrf: 'exempt' },
			),
		},
		...moduleRoutes(dependencies, {
			modules: [
				{
					name: 'application',
					routes: defineRoutes({
						declared: get('/declared', hello),
						declaredInput: post('/declaredInput', ({ input }) => input, {
							input: Named,
							csrf: 'exempt',
						}),
					}),
				},
			],
		}),
	},
	{},
	undefined,
	undefined,
	undefined,
	// What `createWebServer` passes for a socket request, so a declared body is read natively.
	{ validate: () => undefined, proxyTrust: NO_PROXY_TRUST, logger, socket: true },
);

const server = { requestIP: () => ({ address: '127.0.0.1' }), timeout() {} };

const body = '{"id":11,"name":"Ada"}';

const json = (path: string) => () =>
	new Request(`https://probe.example${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
		body,
	});

const paths: Partial<Record<string, string>> = {
	signedIn: '/business',
	declared: '/api/v1/declared',
	declaredInput: '/api/v1/declaredInput',
};

const requests = {
	business: () => new Request('https://probe.example/business'),
	// The same route with a session cookie; credential verification itself is a stub.
	signedIn: () =>
		new Request('https://probe.example/business', { headers: { cookie: 'session=probe' } }),
	echo: json('/echo'),
	// A declared route beside the `kernel.route` handler that does the same work.
	declared: () => new Request('https://probe.example/api/v1/declared'),
	validated: json('/validated'),
	declaredInput: json('/api/v1/declaredInput'),
};

async function once(name: keyof typeof requests): Promise<void> {
	const path = paths[name] ?? `/${name}`;

	const response = await routes[path]?.(requests[name](), server as never);

	if (response?.status !== 200) {
		throw new Error(`${name} answered ${response?.status}`);
	}
}

const result: Record<string, Record<string, number>> = {};

for (const name of Object.keys(requests) as (keyof typeof requests)[]) {
	// The first requests build per-route state that later requests reuse.
	for (let i = 0; i < 20; i++) {
		await once(name);
	}

	const before = heapStats().objectTypeCounts;

	storeRuns = 0;

	for (let i = 0; i < REQUESTS; i++) {
		await once(name);
	}

	const after = heapStats().objectTypeCounts;

	const perRequest = (type: string) =>
		Math.round(((after[type] ?? 0) - (before[type] ?? 0)) / REQUESTS);

	result[name] = {
		functions: perRequest('Function'),
		objects: perRequest('Object'),
		promises: perRequest('Promise'),
		storeRuns: Math.round(storeRuns / REQUESTS),
	};
}

const [pool] = await application.run((scope) =>
	scope.resolve(DATABASE_POOL_METRICS_TOKEN).snapshot(),
);

const acquisitions = pool?.acquisitions.reduce((total, entry) => total + entry.count, 0);

console.log(JSON.stringify({ requests: result, acquisitions }));
process.exit(0);
