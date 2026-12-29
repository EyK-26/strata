import { describe, expect, spyOn, test } from 'bun:test';

import { CORE_AUTH_TOKEN, CORE_POLICY_GATE_TOKEN, QUEUE_TOKEN } from '#bootstrap/config';
import { defineRoutes, get } from '#bootstrap/routes';
import { AuthManager, GuestGuard } from '#core/auth/guard';
import { PolicyGate } from '#core/auth/policy';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import {
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	CORE_HTTP_THROTTLES_TOKEN,
} from '#core/contracts/serviceTokens';
import { throttleAddressIdentity } from '#core/http/clientIp';
import { createCsrfTokenCookie, csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import {
	assertMemoryThrottleStoreOptions,
	createMemoryThrottleStore,
} from '#core/http/memoryThrottleMiddleware';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import {
	assertThrottlePolicy,
	type ThrottleStore,
	validateThrottles,
} from '#core/http/throttleMiddleware';

import { throttleStoreService } from '../../src/bootstrap/application/throttleStore';
import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { HTTP_PERSISTENCE_OPTIONS } from '../../src/bootstrap/httpPersistence';
import { resolveHttpResponsePolicy } from '../../src/bootstrap/httpResponsePolicy';
import { ServiceContainer } from '../../src/core/contracts/container';
import { runWithLogger } from '../../src/core/logging/logger';
import { moduleRoutes } from '../helpers/compileRoutes';
import { guestGuardOptions } from '../helpers/devAuthHeaders';
import { enterTransport } from '../helpers/enterTransport';
import { inlineQueue } from '../helpers/inlineQueue';
import { routeHandler } from '../helpers/routeHandler';
import { runtimeSettings } from '../helpers/runtimeSettings';
import { sharedThrottles } from '../helpers/sharedThrottles';
import { startServices } from '../helpers/startServices';
import { createThrottleMiddleware } from '../helpers/throttleMiddleware';
import { createMockDependencies } from '../unit/testHelpers';

type Phases = string[];

const api = (maxAttempts: number, decaySeconds = 60) => ({
	scope: 'throttle',
	maxAttempts,
	decaySeconds,
});

/** A kernel with a two-per-minute API limit whose invocations record their phase. */
function throttledDependencies(container = new ServiceContainer(), phases: Phases = []) {
	const config = runtimeSettings();

	config.redisUrl = '';
	container.set(APPLICATION_SETTINGS, config);
	container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));
	container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate());
	container.set(QUEUE_TOKEN, inlineQueue());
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
			workspaceAbilities: () => [],
			workspace: async () => null,
		}),
		responsePolicy: resolveHttpResponsePolicy({ RATE_LIMIT_PER_MINUTE: '2' }),
		workspaces: false,
		production: false,
		allowWorkspaceDevHeaders: false,
	});
}

const CLIENT = '203.0.113.40';

const fromClient = <T>(work: () => Promise<T>, ipAddress = CLIENT) =>
	runWithRequestMeta({ ipAddress, userAgent: null }, work);

async function statuses(
	route: (request: Request) => Promise<Response> | Response,
	count: number,
	address = CLIENT,
): Promise<number[]> {
	const seen: number[] = [];

	const enter = enterTransport(route, { address });

	for (let index = 0; index < count; index += 1) {
		seen.push((await enter(new Request('https://api.test/resource'))).status);
	}

	return seen;
}

describe('API throttle composition', () => {
	test('a full API store admits another client into bounded overflow without evicting the first lockout', async () => {
		const container = new ServiceContainer();

		const store = createMemoryThrottleStore({ maxBuckets: 1, overflowIdentities: 1 });

		container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, sharedThrottles(store));
		const kernel = createHttpKernel(throttledDependencies(container));

		try {
			const route = kernel.route(async () => new Response('ok'));

			expect(await statuses(route, 3, '203.0.113.1')).toEqual([200, 200, 429]);
			expect(await statuses(route, 3, '203.0.113.2')).toEqual([200, 200, 429]);
			expect(await statuses(route, 1, '203.0.113.3')).toEqual([429]);
			expect(await statuses(route, 1, '203.0.113.1')).toEqual([429]);
		} finally {
			store.dispose();
		}
	});

	test('a declared route counts once against the API limit, also when it names it', async () => {
		const respond = () => new Response('ok');

		const routes = moduleRoutes(throttledDependencies(), {
			modules: [
				{
					name: 'application',
					routes: defineRoutes({
						plain: get('/plain', respond),
						named: get('/named', respond, { throttle: 'api' }),
					}),
				},
			],
		});

		const route = (path: string) => routeHandler(routes, `/api/v1${path}`);

		expect(await statuses(route('/plain'), 3, '203.0.113.51')).toEqual([200, 200, 429]);
		expect(await statuses(route('/named'), 3, '203.0.113.52')).toEqual([200, 200, 429]);
	});

	test('a declared route with its own throttle is limited by that one alone', async () => {
		const container = new ServiceContainer();

		container.set(
			CORE_HTTP_THROTTLES_TOKEN,
			validateThrottles({ ingest: { maxAttempts: 5, decaySeconds: 60 } }),
		);

		const routes = moduleRoutes(throttledDependencies(container), {
			modules: [
				{
					name: 'application',
					routes: defineRoutes({
						ingest: get('/ingest', () => Response.json({}), { throttle: 'ingest' }),
					}),
				},
			],
		});

		expect(await statuses(routeHandler(routes, '/api/v1/ingest'), 6, '203.0.113.44')).toEqual([
			200, 200, 200, 200, 200, 429,
		]);
	});

	test('a throttle misconfiguration fails when the kernel is built, not on a request', () => {
		// A malformed variable is rejected while the policy is read, before any kernel exists.
		for (const value of ['-1', '1.5', '12O']) {
			expect(() => resolveHttpResponsePolicy({ RATE_LIMIT_PER_MINUTE: value })).toThrow(
				`RATE_LIMIT_PER_MINUTE=${JSON.stringify(value)}: expected an integer >= 1`,
			);
		}

		for (const maxAttempts of [-1, 1.5]) {
			const dependencies = throttledDependencies();

			const options = dependencies.container.resolve(HTTP_PERSISTENCE_OPTIONS);

			dependencies.container.set(
				HTTP_PERSISTENCE_OPTIONS,
				Object.freeze({
					...options,
					responsePolicy: { ...options.responsePolicy, rateLimitPerMinute: maxAttempts },
				}),
			);
			expect(() => createHttpKernel(dependencies)).toThrow('maxAttempts');
		}

		const dependencies = throttledDependencies();

		const options = dependencies.container.resolve(HTTP_PERSISTENCE_OPTIONS);

		dependencies.container.set(
			HTTP_PERSISTENCE_OPTIONS,
			Object.freeze({
				...options,
				responsePolicy: { ...options.responsePolicy, memoryThrottle: { overflowIdentities: 0 } },
			}),
		);
		expect(() => createHttpKernel(dependencies)).toThrow('Invalid memory throttle overflow size.');
	});

	test('a store that cannot be resolved or cannot answer refuses with 503', async () => {
		for (const shared of [
			{
				closed: false,
				clear() {},
				resolve(): ThrottleStore {
					throw new Error('application is closing');
				},
			},
			{
				closed: false,
				clear() {},
				resolve: (): ThrottleStore => ({
					attempt: async () => {
						throw new Error('custom store failure');
					},
					dispose: () => undefined,
				}),
			},
		]) {
			const container = new ServiceContainer();

			container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, shared);

			const kernel = createHttpKernel(throttledDependencies(container));

			const route = kernel.route(async () => new Response('ok'));

			expect(await statuses(route, 2)).toEqual([503, 503]);
		}
	});

	test("an error of the application's quota is a logged 500, and the route is not reached", async () => {
		for (const [quota, logged] of [
			[
				() => {
					throw new Error('plan lookup failed');
				},
				'plan lookup failed',
			],
			[() => Number.NaN, 'must return a whole number of requests, not NaN'],
		] satisfies [() => number, string][]) {
			const errors: string[] = [];

			const ignore = () => {};

			const error = (message: string, context?: unknown) =>
				void errors.push(`${message} ${Bun.inspect(context)}`);

			const container = new ServiceContainer();

			container.set(CORE_HTTP_THROTTLES_TOKEN, { api: { quota } });

			const kernel = createHttpKernel(throttledDependencies(container));

			let handled = false;

			const route = kernel.route(async () => {
				handled = true;

				return new Response('ok');
			});

			const response = await runWithLogger(
				{ debug: ignore, info: ignore, warn: ignore, error },
				() => enterTransport(route)(new Request('https://api.test/widgets')),
			);

			expect(response.status).toBe(500);
			expect(await response.json()).toMatchObject({ code: 'internal_error' });
			expect(errors).toEqual([expect.stringContaining(logged)]);
			expect(handled).toBe(false);
		}
	});

	test('a registration is refused once the application has stopped', async () => {
		const container = new ServiceContainer();

		const throttles = sharedThrottles();

		container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, throttles);

		const kernel = createHttpKernel(throttledDependencies(container));

		const register = enterTransport(
			kernel.route(async () => new Response('ok'), { throttle: 'register' }),
			{ address: CLIENT },
		);

		const issued = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

		const post = (route: typeof register) => () =>
			route(
				new Request('https://api.test/login', {
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						origin: 'https://api.test',
						cookie: issued.cookie.split(';')[0] ?? '',
						'x-csrf-token': issued.token,
					},
					body: JSON.stringify({ email: 'member@example.test' }),
				}),
			);

		expect((await post(register)()).status).toBe(200);
		throttles.close();
		expect((await post(register)()).status).toBe(503);
	});

	test('a refused request never opens the business invocation', async () => {
		const phases: Phases = [];

		const kernel = createHttpKernel(throttledDependencies(new ServiceContainer(), phases));

		let handled = 0;

		const api = kernel.route(async () => {
			handled += 1;

			return new Response('ok');
		});

		expect(await statuses(api, 2)).toEqual([200, 200]);
		phases.length = 0;
		expect(await statuses(api, 1)).toEqual([429]);
		expect(phases).toEqual(['metadata']);
		expect(handled).toBe(2);
	});

	test('kernels of one application count against the shared store', async () => {
		const container = new ServiceContainer();

		const shared = sharedThrottles();

		container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, shared);

		const dependencies = throttledDependencies(container);

		const first = createHttpKernel(dependencies);

		const second = createHttpKernel(dependencies);

		const a = first.route(async () => new Response('a'));

		const b = second.route(async () => new Response('b'));

		expect(await statuses(a, 2)).toEqual([200, 200]);
		expect(await statuses(b, 1)).toEqual([429]);
		expect(shared.created).toHaveLength(1);
	});

	test('the application shares one store and closes it when it stops', async () => {
		const { application, container } = await startServices([throttleStoreService]);

		const shared = container.resolve(CORE_HTTP_THROTTLE_STORE_TOKEN);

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
		expect(shared.closed).toBe(false);

		await application.stop();
		expect(shared.closed).toBe(true);
		expect(dispose).toHaveBeenCalledTimes(1);
	});

	test('a stopped application creates no store', async () => {
		const { application, container } = await startServices([throttleStoreService]);

		const shared = container.resolve(CORE_HTTP_THROTTLE_STORE_TOKEN);

		await application.stop();

		let creations = 0;

		expect(() =>
			shared.resolve(() => {
				creations += 1;

				return createMemoryThrottleStore();
			}),
		).toThrow('disposed');
		expect(creations).toBe(0);
	});
});

describe('memory throttle store', () => {
	const overflowing = (maxAttempts: number, decaySeconds = 60) => ({
		...api(maxAttempts, decaySeconds),
		overflow: true,
	});

	test('identities past the bucket bound share an overflow sized for overflowIdentities', async () => {
		const store = createMemoryThrottleStore({ maxBuckets: 1, overflowIdentities: 2 });

		try {
			expect(await store.attempt('owner', overflowing(1))).toBe('allowed');
			// Two overflow identities at one attempt each fill the shared overflow bucket.
			expect(await store.attempt('late-a', overflowing(1))).toBe('allowed');
			expect(await store.attempt('late-b', overflowing(1))).toBe('allowed');
			expect(await store.attempt('late-c', overflowing(1))).toBe('limited');
			// The live bucket is never evicted, so its lockout holds.
			expect(await store.attempt('owner', overflowing(1))).toBe('limited');
			// Another window has its own buckets.
			expect(await store.attempt('late-a', overflowing(1, 30))).toBe('allowed');
			expect(store.stats()).toMatchObject({ retainedBuckets: 2, disposed: false });
		} finally {
			store.dispose();
		}

		expect(await store.attempt('owner', overflowing(1))).toBe('unavailable');
		expect(store.stats()).toMatchObject({ retainedBuckets: 0, disposed: true });
	});

	test('without overflow a full scope refuses new identities, so one account never gets more guesses', async () => {
		const store = createMemoryThrottleStore({ maxBuckets: 2, overflowIdentities: 100 });

		const login = { scope: 'login-throttle', maxAttempts: 5, decaySeconds: 60 };

		try {
			// One address fills the scope with emails it does not care about.
			expect(await store.attempt('flood-1', login)).toBe('allowed');
			expect(await store.attempt('flood-2', login)).toBe('allowed');

			const victim: string[] = [];

			for (let guess = 0; guess < 10; guess += 1) {
				victim.push(await store.attempt('victim', login));
			}

			expect(victim).toEqual(Array(10).fill('unavailable'));
		} finally {
			store.dispose();
		}
	});

	test('each scope keeps its own buckets and overflow, so a flood in one leaves the others alone', async () => {
		const store = createMemoryThrottleStore({ maxBuckets: 1, overflowIdentities: 1 });

		const register = {
			scope: 'register-throttle:',
			maxAttempts: 2,
			decaySeconds: 60,
			overflow: true,
		};

		try {
			for (let index = 0; index < 5; index += 1) {
				await store.attempt(`login-${index}`, {
					scope: 'login-throttle',
					maxAttempts: 2,
					decaySeconds: 60,
				});
			}

			await store.attempt('api-owner', overflowing(2));
			// The API overflow is now in use; register still has a free bucket and its own overflow.
			expect(await store.attempt('api-late', overflowing(2))).toBe('allowed');
			expect(await store.attempt('register-first', register)).toBe('allowed');
			expect(await store.attempt('register-late', register)).toBe('allowed');
			expect(await store.attempt('register-late', register)).toBe('allowed');
			expect(await store.attempt('register-late', register)).toBe('limited');
		} finally {
			store.dispose();
		}
	});

	test('the overflow refuses once it holds the maximum number of distinct limits', async () => {
		const store = createMemoryThrottleStore({ maxBuckets: 1 });

		try {
			await store.attempt('owner', overflowing(1));

			for (let limit = 1; limit <= 1024; limit += 1) {
				expect(await store.attempt('late', overflowing(limit))).toBe('allowed');
			}

			expect(await store.attempt('late', overflowing(1025))).toBe('unavailable');
		} finally {
			store.dispose();
		}
	});

	test('more than 64 scope and window pairs is refused', async () => {
		const store = createMemoryThrottleStore();

		try {
			for (let window = 1; window <= 64; window += 1) {
				expect(await store.attempt('client', api(1, window))).toBe('allowed');
			}

			expect(await store.attempt('client', api(1, 65))).toBe('unavailable');
		} finally {
			store.dispose();
		}
	});

	test('rejects invalid options before any store exists', () => {
		for (const overflowIdentities of [0, -1, 1.5, Number.NaN, 1_000_001]) {
			expect(() => createMemoryThrottleStore({ overflowIdentities })).toThrow(
				'Invalid memory throttle overflow size.',
			);
			expect(() => assertMemoryThrottleStoreOptions({ overflowIdentities })).toThrow(
				'Invalid memory throttle overflow size.',
			);
		}

		expect(() => assertMemoryThrottleStoreOptions({ maxBuckets: 0 })).toThrow();
		expect(() => assertMemoryThrottleStoreOptions()).not.toThrow();
	});
});

describe('throttle address identity', () => {
	test('IPv6 counts per /64; IPv4, mapped and NAT64 addresses count per IPv4 address', () => {
		for (const [address, identity] of [
			['203.0.113.7', '203.0.113.7'],
			['2001:db8:1:2:aaaa::1', '2001:db8:1:2::/64'],
			['2001:db8:1:2:ffff:ffff:ffff:ffff', '2001:db8:1:2::/64'],
			['2001:DB8:0:0:1::%eth0', '2001:db8:0:0::/64'],
			['2001:db8::', '2001:db8:0:0::/64'],
			['::ffff:198.51.100.9', '198.51.100.9'],
			['::ffff:c633:6409', '198.51.100.9'],
			// NAT64 translates every IPv4 client into this /96: never one bucket for all of them.
			['64:ff9b::198.51.100.9', '198.51.100.9'],
			['64:ff9b::c633:640a', '198.51.100.10'],
		] as const) {
			expect(throttleAddressIdentity(address)).toBe(identity);
		}
	});

	test('addresses in ::/64 count per address, so IPv4-compatible clients stay apart', () => {
		for (const [address, identity] of [
			['::1', '0:0:0:0:0:0:0:1'],
			['::198.51.100.9', '0:0:0:0:0:0:c633:6409'],
			['::198.51.100.10', '0:0:0:0:0:0:c633:640a'],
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
			'1.2.3.4::',
			'[2001:db8::1]',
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
			const middleware = createThrottleMiddleware(policy);

			const request = () =>
				fromClient(async () =>
					middleware(new Request('https://api.test/login'), async () => new Response('ok')),
				);

			expect((await request()).status).toBe(200);
			middleware.dispose();
			expect((await request()).status).toBe(503);

			expect(await store.attempt('still-open', api(1))).toBe('allowed');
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
