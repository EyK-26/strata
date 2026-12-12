import { describe, expect, spyOn, test } from 'bun:test';

import { buildModuleRoutes } from '@getstrata/bootstrap/buildModuleRoutes';
import {
	CORE_AUTH_TOKEN,
	CORE_CONFIG_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_QUEUE_TOKEN,
	REDIS_URL_CONFIG_KEY,
} from '@getstrata/bootstrap/config';
import { createApplicationContext } from '@getstrata/bootstrap/context';
import type { AppModule, ServiceProvider } from '@getstrata/bootstrap/contracts';
import { ConfigStore, ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHttpKernel } from '@getstrata/bootstrap/httpKernel';
import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import { PolicyGate } from '@getstrata/core/auth/policy';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import {
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
} from '@getstrata/core/contracts/serviceTokens';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { throttleAddressIdentity } from '@getstrata/core/http/clientIp';
import { createLoginThrottleMiddleware } from '@getstrata/core/http/loginThrottleMiddleware';
import { createMemoryThrottleStore } from '@getstrata/core/http/memoryThrottleMiddleware';
import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import {
	assertThrottlePolicy,
	createThrottleMiddleware,
	type ThrottleStore,
} from '@getstrata/core/http/throttleMiddleware';
import { SyncQueue } from '@getstrata/core/queue';

import { resolveHttpResponsePolicy } from '../../src/bootstrap/providers/config';
import { guestGuardOptions } from '../helpers/devAuthHeaders';

import { createMockDependencies } from './testHelpers';

type Phases = string[];

/** A kernel with a two-per-minute API limit whose invocations record their phase. */
function throttledDependencies(container = new ServiceContainer(), phases: Phases = []) {
	const config = new ConfigStore();

	config.set(REDIS_URL_CONFIG_KEY, '');
	container.set(CORE_CONFIG_TOKEN, config);
	container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));
	container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate());
	container.set(CORE_QUEUE_TOKEN, new SyncQueue());
	container.set(CORE_ABILITY_CHECKER_TOKEN, {
		requireAbility: () => undefined,
		tokenCan: () => true,
	});

	const guest = new AuthManager(new GuestGuard(guestGuardOptions()));

	const real = createMockDependencies(new ServiceContainer()).invoke;

	const invoke: PersistenceInvocation = (envelope, work) => {
		phases.push(String(envelope.metadata?.phase));

		return real(envelope, work);
	};

	return createMockDependencies(container, undefined, undefined, invoke, {
		metadata: () => ({
			authenticate: (request) => guest.authenticate(request),
			memberships: async () => [],
			userTenantId: async () => {
				throw new Error('Tenancy is off for throttle probes.');
			},
			tenant: async () => null,
		}),
		responsePolicy: resolveHttpResponsePolicy({ RATE_LIMIT_PER_MINUTE: '2' }),
		tenancy: 'none',
		production: false,
		allowTenantDevHeaders: false,
	});
}

const fromClient = <T>(work: () => Promise<T>, ipAddress = '203.0.113.40') =>
	runWithRequestMeta({ ipAddress, userAgent: null }, work);

async function statuses(
	route: (request: Request) => Promise<Response> | Response,
	count: number,
	ipAddress?: string,
): Promise<number[]> {
	const seen: number[] = [];

	for (let index = 0; index < count; index += 1) {
		seen.push(
			(await fromClient(async () => route(new Request('https://api.test/resource')), ipAddress))
				.status,
		);
	}

	return seen;
}

function fixtureDependencies(): ServiceProvider {
	return {
		name: 'fixture.dependencies',
		register({ dependencies }) {
			dependencies.cache = new CacheRepository(new SimpleCacheStore(new SimpleCache(1000, 10)));
			dependencies.storage = {
				async put(path) {
					return path;
				},
				async get() {
					return null;
				},
				async delete() {},
			};
		},
	};
}

const contextOptions = () => ({
	connection: 'main',
	definition: {
		providers: [],
		services: createDatabaseBindings({
			default: 'main',
			connections: { main: { driver: 'sqlite' as const, filename: ':memory:' } },
		}),
	},
});

describe('API throttle composition', () => {
	test('a request counts once however many API wrappers a route nests', async () => {
		const kernel = createHttpKernel(throttledDependencies());

		try {
			const nested = kernel.wrap(
				'api',
				kernel.wrap(
					'api',
					kernel.wrap('api', async () => new Response('ok')),
				),
			);

			// Counting per wrapper would refuse the second request of a two-per-minute limit.
			expect(await statuses(nested, 3)).toEqual([200, 200, 429]);
		} finally {
			kernel.dispose();
		}
	});

	test('module API routes count once, also when the module handler wraps itself', async () => {
		const container = new ServiceContainer();

		const dependencies = throttledDependencies(container);

		const reports: AppModule = {
			name: 'reports',
			routes: ({ kernel }) => ({
				'/reports/plain': async () => Response.json({ ok: true }),
				'/reports/wrapped': kernel.wrap('api', async () => Response.json({ ok: true })),
			}),
		};

		const routes = buildModuleRoutes(dependencies, { modules: [reports] });

		const route = (path: string) => {
			const entry = routes[path];

			if (typeof entry !== 'function') {
				throw new Error(`Missing route ${path}`);
			}

			return (request: Request) => Promise.resolve(entry(request));
		};

		expect(await statuses(route('/reports/wrapped'), 3, '203.0.113.41')).toEqual([200, 200, 429]);
		// A module route without its own API wrapper is still throttled.
		expect(await statuses(route('/reports/plain'), 3, '203.0.113.42')).toEqual([200, 200, 429]);
	});

	test('route maps count against the API limit, as the API group once did', async () => {
		const kernel = createHttpKernel(throttledDependencies());

		try {
			const routes = kernel.wrapRouteMap(
				{ '/mfa/status': { GET: async () => Response.json({ ok: true }) } },
				kernel.group('api'),
			);

			const methods = routes['/mfa/status'];

			const route =
				methods && typeof methods === 'object' ? Reflect.get(methods, 'GET') : undefined;

			if (typeof route !== 'function') {
				throw new Error('Missing route map handler');
			}

			expect(await statuses(route, 3, '203.0.113.43')).toEqual([200, 200, 429]);
		} finally {
			kernel.dispose();
		}
	});

	test('a refused request never opens the business invocation', async () => {
		const phases: Phases = [];

		const kernel = createHttpKernel(throttledDependencies(new ServiceContainer(), phases));

		let handled = 0;

		try {
			const api = kernel.wrap('api', async () => {
				handled += 1;

				return new Response('ok');
			});

			expect(await statuses(api, 2)).toEqual([200, 200]);
			phases.length = 0;
			expect(await statuses(api, 1)).toEqual([429]);
			expect(phases).toEqual(['metadata']);
			expect(handled).toBe(2);
		} finally {
			kernel.dispose();
		}
	});

	test('kernels of one application count against the shared store', async () => {
		const container = new ServiceContainer();

		const created: ThrottleStore[] = [];

		let shared: ThrottleStore | undefined;

		container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, {
			resolve(create) {
				if (!shared) {
					shared = create();
					created.push(shared);
				}

				return shared;
			},
		});

		const dependencies = throttledDependencies(container);

		const first = createHttpKernel(dependencies);

		const second = createHttpKernel(dependencies);

		try {
			const a = first.wrap('api', async () => new Response('a'));

			const b = second.wrap('api', async () => new Response('b'));

			expect(await statuses(a, 2)).toEqual([200, 200]);
			expect(await statuses(b, 1)).toEqual([429]);
			expect(created).toHaveLength(1);
		} finally {
			first.dispose();
			second.dispose();
		}

		// The application owns the shared store; a kernel never closes it.
		expect(await shared?.attempt('after-dispose', 5, 60)).toBe('allowed');
		shared?.dispose();
	});

	test('the application context shares one store and closes it with the application', async () => {
		const handle = createApplicationContext([fixtureDependencies()], contextOptions());

		const context = await handle.start();

		const shared = context.container.resolve(CORE_HTTP_THROTTLE_STORE_TOKEN);

		const store = createMemoryThrottleStore();

		const dispose = spyOn(store, 'dispose');

		let creations = 0;

		const create = () => {
			creations += 1;

			return store;
		};

		expect(shared.resolve(create)).toBe(store);
		expect(shared.resolve(create)).toBe(store);
		expect(creations).toBe(1);
		expect(dispose).not.toHaveBeenCalled();

		await handle.application.stop();
		expect(dispose).toHaveBeenCalledTimes(1);
	});

	test('a store created after the application closed is disposed, never leaked', async () => {
		const handle = createApplicationContext([fixtureDependencies()], contextOptions());

		const context = await handle.start();

		const shared = context.container.resolve(CORE_HTTP_THROTTLE_STORE_TOKEN);

		await handle.application.stop();

		const store = createMemoryThrottleStore();

		expect(() => shared.resolve(() => store)).toThrow();
		expect(store.stats().disposed).toBe(true);
	});
});

describe('memory throttle store', () => {
	test('identities past the bucket bound share an overflow sized for overflowIdentities', async () => {
		const store = createMemoryThrottleStore({ maxBuckets: 1, overflowIdentities: 2 });

		try {
			expect(await store.attempt('owner', 1, 60)).toBe('allowed');
			// Two overflow identities at one attempt each fill the shared overflow bucket.
			expect(await store.attempt('late-a', 1, 60)).toBe('allowed');
			expect(await store.attempt('late-b', 1, 60)).toBe('allowed');
			expect(await store.attempt('late-c', 1, 60)).toBe('limited');
			// The live bucket is never evicted, so its lockout holds.
			expect(await store.attempt('owner', 1, 60)).toBe('limited');
			// Another window has its own buckets.
			expect(await store.attempt('late-a', 1, 30)).toBe('allowed');
			expect(store.stats()).toMatchObject({ retainedBuckets: 2, disposed: false });
		} finally {
			store.dispose();
		}

		expect(await store.attempt('owner', 1, 60)).toBe('unavailable');
		expect(store.stats()).toMatchObject({ retainedBuckets: 0, disposed: true });
	});

	test('the overflow refuses once it holds the maximum number of distinct limits', async () => {
		const store = createMemoryThrottleStore({ maxBuckets: 1 });

		try {
			await store.attempt('owner', 1, 60);

			for (let limit = 1; limit <= 1024; limit += 1) {
				expect(await store.attempt('late', limit, 60)).toBe('allowed');
			}

			expect(await store.attempt('late', 1025, 60)).toBe('unavailable');
		} finally {
			store.dispose();
		}
	});

	test('rejects an invalid overflow size', () => {
		for (const overflowIdentities of [0, -1, 1.5, Number.NaN, 1_000_001]) {
			expect(() => createMemoryThrottleStore({ overflowIdentities })).toThrow(
				'Invalid memory throttle overflow size.',
			);
		}
	});
});

describe('throttle address identity', () => {
	test('IPv6 counts per /64; IPv4 and IPv4-mapped addresses count per address', () => {
		for (const [address, identity] of [
			['203.0.113.7', '203.0.113.7'],
			['2001:db8:1:2:aaaa::1', '2001:db8:1:2::/64'],
			['2001:db8:1:2:ffff:ffff:ffff:ffff', '2001:db8:1:2::/64'],
			['2001:DB8:0:0:1::%eth0', '2001:db8:0:0::/64'],
			['::1', '0:0:0:0::/64'],
			['::ffff:198.51.100.9', '198.51.100.9'],
			['::ffff:c633:6409', '198.51.100.9'],
			['64:ff9b::198.51.100.9', '64:ff9b:0:0::/64'],
		] as const) {
			expect(throttleAddressIdentity(address)).toBe(identity);
		}
	});

	test('anything that is not an IPv6 address counts as itself', () => {
		for (const address of [
			'unknown',
			'1::2::3',
			'1:2:3:4:5:6:7:8:9',
			'1:2:3',
			'::g',
			'::ffff:1.2.3',
			'::ffff:1.2.3.256',
			'1:2:3:4:5:6:7::8',
		]) {
			expect(throttleAddressIdentity(address)).toBe(address);
		}
	});
});

describe('throttles over a shared store', () => {
	test('disposing a middleware stops it but leaves the shared store to its owner', async () => {
		const store = createMemoryThrottleStore();

		const policy = { store, maxAttempts: 5, decaySeconds: 60 };

		try {
			for (const middleware of [
				createThrottleMiddleware(policy),
				createLoginThrottleMiddleware(policy),
			]) {
				const request = () =>
					fromClient(async () =>
						middleware(new Request('https://api.test/login'), async () => new Response('ok')),
					);

				expect((await request()).status).toBe(200);
				middleware.dispose();
				expect((await request()).status).toBe(503);
			}

			expect(await store.attempt('still-open', 1, 60)).toBe('allowed');
		} finally {
			store.dispose();
		}
	});

	test('rejects a policy no store can hold', () => {
		for (const [policy, message] of [
			[{ maxAttempts: -1, decaySeconds: 60 }, 'maxAttempts must be a non-negative safe integer'],
			[{ maxAttempts: 1.5, decaySeconds: 60 }, 'maxAttempts must be a non-negative safe integer'],
			[{ maxAttempts: 1, decaySeconds: -1 }, 'decaySeconds must be a finite window'],
			[
				{ maxAttempts: 1, decaySeconds: Number.POSITIVE_INFINITY },
				'decaySeconds must be a finite window',
			],
			[{ maxAttempts: 1, decaySeconds: 25 * 24 * 3600 }, 'decaySeconds must be a finite window'],
		] as const) {
			expect(() => assertThrottlePolicy(policy)).toThrow(message);
		}
	});
});
