// End-to-end through the real HttpKernel (memory API throttle, limit 3/min): failed Basic
// credentials are rejected in the metadata invocation and never reach the API throttle.
import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { CacheRepository } from '/home/user/strata/src/core/cache/repository';
import { SimpleCache } from '/home/user/strata/src/core/cache/simpleCache';
import { SimpleCacheStore } from '/home/user/strata/src/core/cache/simpleCacheStore';
import { ServiceContainer } from '/home/user/strata/src/core/contracts/container';
import { CORE_CONFIG_TOKEN } from '/home/user/strata/src/core/contracts/serviceTokens';
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { csrfMiddlewareOptionsFromEnvironment } from '/home/user/strata/src/core/http/csrfMiddleware';
import { createApplication } from '/home/user/strata/src/core/runtime/application';
import { createStorageDriver, StorageManager } from '/home/user/strata/src/core/storage/storage';
import { createHttpKernel } from '/home/user/strata/src/bootstrap/httpKernel';
import { HTTP_PERSISTENCE_OPTIONS } from '/home/user/strata/src/bootstrap/httpPersistence';
import { createPersistenceInvocation } from '/home/user/strata/src/bootstrap/persistenceInvocation';

test('Basic failures are not counted by the API throttle', async () => {
	const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'main', connections: { main: { driver: 'sqlite', filename: ':memory:' } } }) });
	await app.start();
	const container = new ServiceContainer();
	let passwordChecks = 0;
	container.set(CORE_CONFIG_TOKEN, { get: () => undefined, getRequired: () => { throw new Error('no'); }, has: () => false });
	container.set(HTTP_PERSISTENCE_OPTIONS, {
		csrf: csrfMiddlewareOptionsFromEnvironment(process.env), tenancy: 'none', production: false, allowTenantDevHeaders: false,
		responsePolicy: { rateLimitPerMinute: 3, namespace: 'strata:audit:verify-security' },
		metadata: () => ({
			authenticate: async (request: Request) => {
				passwordChecks++; // stands for BasicAuthGuard's bcrypt verification
				return request.headers.get('authorization') === 'Basic right'
					? { status: 'authenticated', user: { id: 42, role: 'member' }, credentialSource: 'basic' }
					: { status: 'invalid', user: null, credentialSource: 'basic' };
			},
			memberships: async () => [], userTenantId: async () => 1, tenant: async () => null,
		}),
	} as any);
	const cache = new CacheRepository(new SimpleCacheStore(new SimpleCache()));
	const kernel = createHttpKernel({ invoke: createPersistenceInvocation(app, 'main'), container, cache, storage: new StorageManager(createStorageDriver({ driver: 'local', rootDirectory: 'storage' })) });
	const route = kernel.wrapApi(async () => new Response('ok'));
	const call = async (auth: string) => (await route(new Request('http://app.test/api/things', { headers: { authorization: auth } }))).status;
	const wrong: number[] = [];
	for (let i = 0; i < 20; i++) wrong.push(await call('Basic wrong'));
	const right: number[] = [];
	for (let i = 0; i < 5; i++) right.push(await call('Basic right'));
	console.log('20 wrong Basic passwords:', wrong.join(' '));
	console.log('5 right Basic passwords: ', right.join(' '));
	console.log('password verifications:', passwordChecks, '(API limit 3/min)');
	assert.ok(wrong.every((s) => s === 401));
	kernel.dispose(); await app.stop(); await cache.close();
});
