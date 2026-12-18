import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';

import {
	CORE_AUTH_TOKEN,
	CORE_CONFIG_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	REDIS_URL_CONFIG_KEY,
} from '@getstrata/bootstrap/config';
import { ConfigStore, ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHttpKernel, readHttpRoutePolicy } from '@getstrata/bootstrap/httpKernel';
import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import { PolicyGate } from '@getstrata/core/auth/policy';
import {
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	CORE_HTTP_THROTTLES_TOKEN,
} from '@getstrata/core/contracts/serviceTokens';
import { throttleAddressIdentity } from '@getstrata/core/http/clientIp';
import { createLoginAdmission } from '@getstrata/core/http/loginThrottleMiddleware';
import { createMemoryThrottleStore } from '@getstrata/core/http/memoryThrottleMiddleware';
import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import {
	createThrottleMiddleware,
	defineThrottles,
	routeThrottleKeyPrefix,
	type ThrottleAttempt,
	type ThrottleStore,
} from '@getstrata/core/http/throttleMiddleware';
import { runWithTenant } from '@getstrata/core/tenant/tenantContext';

import { resolveHttpResponsePolicy } from '../../src/bootstrap/providers/config';
import { guestGuardOptions } from '../helpers/devAuthHeaders';
import { createMockDependencies } from '../unit/testHelpers';

const ADDRESS = '203.0.113.40';

const EMAIL = 'member@example.test';

/** A shared memory store that records every attempt the kernel makes. */
function recordingStore() {
	const inner = createMemoryThrottleStore();

	const attempts: Array<{ key: string; attempt: ThrottleAttempt }> = [];

	const store: ThrottleStore = {
		attempt(key, attempt) {
			attempts.push({ key, attempt: { ...attempt } });

			return inner.attempt(key, attempt);
		},
		dispose: () => inner.dispose(),
	};

	return { store, attempts };
}

function kernelWith(
	store: ThrottleStore,
	environment: Record<string, string> = {},
	configure: (container: ServiceContainer) => void = () => {},
) {
	const container = new ServiceContainer();

	configure(container);

	const config = new ConfigStore();

	config.set(REDIS_URL_CONFIG_KEY, '');
	container.set(CORE_CONFIG_TOKEN, config);
	container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));
	container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate());
	container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, { resolve: () => store });

	const guest = new AuthManager(new GuestGuard(guestGuardOptions()));

	const dependencies = createMockDependencies(container, undefined, undefined, undefined, {
		metadata: () => ({
			authenticate: (request) => guest.authenticate(request),
			memberships: async () => [],
			userTenantId: async () => {
				throw new Error('Tenancy is off for throttle probes.');
			},
			tenant: async () => null,
		}),
		responsePolicy: resolveHttpResponsePolicy({
			APP_KEY_PREFIX: 'throttle-app',
			LOGIN_RATE_LIMIT_PER_WINDOW: '3',
			LOGIN_RATE_LIMIT_WINDOW_SECONDS: '120',
			REGISTER_RATE_LIMIT_PER_WINDOW: '2',
			REGISTER_RATE_LIMIT_WINDOW_SECONDS: '90',
			...environment,
		}),
		tenancy: 'none',
		production: false,
		allowTenantDevHeaders: false,
	});

	return createHttpKernel(dependencies);
}

const post = (path: string) =>
	new Request(`https://api.test${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ email: EMAIL }),
	});

/** Requests arrive from one client address on a matched route template. */
const fromClient = <T>(routeTemplate: string, work: () => Promise<T>) =>
	runWithRequestMeta({ ipAddress: ADDRESS, userAgent: null, routeTemplate }, work);

/** A no-tenancy application establishes its single tenant for every request. */
const TENANT = { id: 1, slug: 'default' };

/** The stored key layout of earlier releases, spelled out independently of the code. */
function legacyKey(prefix: string, routeTemplate: string, identity: string): string {
	const bucket = JSON.stringify([TENANT.id, 'POST', routeTemplate, identity]);

	return `throttle-app:${prefix}:${createHash('sha256').update(bucket).digest('hex')}`;
}

const ok = async () => new Response('ok');

describe('built-in route throttles keep their limits and stored keys', () => {
	test('login counts per address and email under login-throttle', async () => {
		const { store, attempts } = recordingStore();

		const kernel = kernelWith(store);

		try {
			const login = kernel.route(ok, { throttle: 'login', csrf: 'exempt' });

			const statuses: number[] = [];

			for (let index = 0; index < 4; index += 1) {
				statuses.push((await fromClient('/login', async () => login(post('/login')))).status);
			}

			expect(statuses).toEqual([200, 200, 200, 429]);
			const identity = JSON.stringify([throttleAddressIdentity(ADDRESS), EMAIL]);

			expect(attempts.map(({ key, attempt }) => ({ key, attempt }))).toEqual(
				Array(4).fill({
					key: legacyKey('login-throttle', '/login', identity),
					attempt: { scope: 'login-throttle', maxAttempts: 3, decaySeconds: 120 },
				}),
			);
		} finally {
			kernel.dispose();
			store.dispose();
		}
	});

	test('register counts per caller under register-throttle:', async () => {
		const { store, attempts } = recordingStore();

		const kernel = kernelWith(store);

		try {
			const register = kernel.route(ok, { throttle: 'register', csrf: 'exempt' });

			const statuses: number[] = [];

			for (let index = 0; index < 3; index += 1) {
				statuses.push(
					(await fromClient('/register', async () => register(post('/register')))).status,
				);
			}

			expect(statuses).toEqual([200, 200, 429]);
			expect(attempts.map(({ key, attempt }) => ({ key, attempt }))).toEqual(
				Array(3).fill({
					key: legacyKey('register-throttle:', '/register', throttleAddressIdentity(ADDRESS)),
					attempt: {
						scope: 'register-throttle:',
						maxAttempts: 2,
						decaySeconds: 90,
						overflow: false,
					},
				}),
			);
		} finally {
			kernel.dispose();
			store.dispose();
		}
	});

	test('counters written by the earlier login and register writers still apply', async () => {
		const store = createMemoryThrottleStore();

		const policy = { store, namespace: 'throttle-app', decaySeconds: 120 };

		// The previous release's writers fill each budget before the kernel sees a request.
		const earlierLogin = createLoginAdmission(store, { ...policy, maxAttempts: 3 });

		const earlierRegister = createThrottleMiddleware({
			...policy,
			maxAttempts: 2,
			decaySeconds: 90,
			keyPrefix: 'register-throttle:',
		});

		for (let index = 0; index < 3; index += 1) {
			expect(
				await fromClient('/login', async () =>
					runWithTenant(TENANT, () => earlierLogin(post('/login'))),
				),
			).toBeUndefined();
		}

		for (let index = 0; index < 2; index += 1) {
			const response = await fromClient('/register', async () =>
				runWithTenant(TENANT, () => earlierRegister(post('/register'), ok)),
			);

			expect(response.status).toBe(200);
		}

		const kernel = kernelWith(store);

		try {
			const login = kernel.route(ok, { throttle: 'login', csrf: 'exempt' });

			const register = kernel.route(ok, { throttle: 'register', csrf: 'exempt' });

			expect((await fromClient('/login', async () => login(post('/login')))).status).toBe(429);
			expect((await fromClient('/register', async () => register(post('/register')))).status).toBe(
				429,
			);
		} finally {
			kernel.dispose();
			store.dispose();
		}
	});
});

const uploads = (container: ServiceContainer) =>
	container.set(
		CORE_HTTP_THROTTLES_TOKEN,
		defineThrottles({ uploads: { maxAttempts: 2, decaySeconds: 30 } }),
	);

describe('applications register named route throttles', () => {
	test('a registered name limits its route under its own key prefix and replaces the API quota', async () => {
		const { store, attempts } = recordingStore();

		// The API quota alone would refuse the third request.
		const kernel = kernelWith(store, { RATE_LIMIT_PER_MINUTE: '1' }, uploads);

		try {
			const route = kernel.route(ok, { throttle: 'uploads', csrf: 'exempt' });

			expect(readHttpRoutePolicy(route)).toContain('throttle:uploads');
			const statuses: number[] = [];

			for (let index = 0; index < 3; index += 1) {
				statuses.push((await fromClient('/uploads', async () => route(post('/uploads')))).status);
			}

			expect(statuses).toEqual([200, 200, 429]);
			expect(attempts).toEqual(
				Array(3).fill({
					key: legacyKey('route-throttle:uploads', '/uploads', throttleAddressIdentity(ADDRESS)),
					attempt: {
						scope: 'route-throttle:uploads',
						maxAttempts: 2,
						decaySeconds: 30,
						overflow: false,
					},
				}),
			);
		} finally {
			kernel.dispose();
			store.dispose();
		}
	});

	test('named throttles share no counters with the built-in throttles, whatever their name', async () => {
		const store = createMemoryThrottleStore();

		const names = [
			'throttle',
			'login-throttle',
			'register-throttle',
			'scim-throttle',
			'credential-v3',
		];

		const kernel = kernelWith(store, {}, (container) =>
			container.set(
				CORE_HTTP_THROTTLES_TOKEN,
				defineThrottles(
					Object.fromEntries(names.map((name) => [name, { maxAttempts: 1, decaySeconds: 60 }])),
				),
			),
		);

		try {
			for (const name of names) {
				expect(routeThrottleKeyPrefix(name)).toBe(`route-throttle:${name}`);
				const route = kernel.route(ok, { throttle: name, csrf: 'exempt' });

				expect((await fromClient('/shared', async () => route(post('/shared')))).status).toBe(200);
				expect((await fromClient('/shared', async () => route(post('/shared')))).status).toBe(429);
			}

			// Every named budget on this route is spent; the built-in ones are untouched.
			const login = kernel.route(ok, { throttle: 'login', csrf: 'exempt' });

			const register = kernel.route(ok, { throttle: 'register', csrf: 'exempt' });

			const api = kernel.route(ok, { csrf: 'exempt' });

			for (const route of [login, register, api]) {
				expect((await fromClient('/shared', async () => route(post('/shared')))).status).toBe(200);
			}
		} finally {
			kernel.dispose();
			store.dispose();
		}
	});

	test('the kernel validates and snapshots the registered names once', async () => {
		const store = createMemoryThrottleStore();

		const source = { uploads: { maxAttempts: 1, decaySeconds: 60 } };

		let container: ServiceContainer | undefined;

		// Bound without defineThrottles: the kernel validates the raw map itself.
		const kernel = kernelWith(store, {}, (owned) => {
			container = owned;
			owned.set(CORE_HTTP_THROTTLES_TOKEN, source);
		});

		try {
			const first = kernel.route(ok, { throttle: 'uploads', csrf: 'exempt' });

			source.uploads.maxAttempts = 100;
			container?.set(CORE_HTTP_THROTTLES_TOKEN, defineThrottles({ exports: source.uploads }));
			const second = kernel.route(ok, { throttle: 'uploads', csrf: 'exempt' });

			expect(() => kernel.route(ok, { throttle: 'exports' })).toThrow(
				'Unknown route throttle "exports".',
			);

			for (const route of [first, second]) {
				const template = route === first ? '/first' : '/second';

				expect((await fromClient(template, async () => route(post(template)))).status).toBe(200);
				expect((await fromClient(template, async () => route(post(template)))).status).toBe(429);
			}
		} finally {
			kernel.dispose();
			store.dispose();
		}

		const invalid = kernelWith(store, {}, (owned) =>
			owned.set(CORE_HTTP_THROTTLES_TOKEN, { login: { maxAttempts: 1, decaySeconds: 1 } }),
		);

		try {
			// Built-ins resolve without the application map; a named route validates it.
			expect(() => invalid.route(ok, { throttle: 'login' })).not.toThrow();
			expect(() => invalid.route(ok, { throttle: 'uploads' })).toThrow(
				'The "login" throttle is built in and cannot be redefined.',
			);
		} finally {
			invalid.dispose();
		}
	});

	test('route declarations refuse malformed and unknown throttle names', () => {
		const store = createMemoryThrottleStore();

		const kernel = kernelWith(store, {}, uploads);

		const withoutNames = kernelWith(store);

		try {
			for (const throttle of [1, {}, '', '   ']) {
				expect(() => kernel.route(ok, { throttle: throttle as never })).toThrow(
					'Invalid route throttle.',
				);
			}

			for (const throttle of ['downloads', 'Uploads', 'constructor', '__proto__']) {
				expect(() => kernel.route(ok, { throttle })).toThrow(
					`Unknown route throttle "${throttle}".`,
				);
			}

			expect(() => withoutNames.route(ok, { throttle: 'uploads' })).toThrow(
				'Unknown route throttle "uploads".',
			);
		} finally {
			kernel.dispose();
			withoutNames.dispose();
			store.dispose();
		}
	});

	test('a disposed kernel refuses requests on its named routes', async () => {
		const store = createMemoryThrottleStore();

		const kernel = kernelWith(store, {}, uploads);

		const route = kernel.route(ok, { throttle: 'uploads', csrf: 'exempt' });

		kernel.dispose();

		try {
			expect((await fromClient('/uploads', async () => route(post('/uploads')))).status).toBe(503);
			expect(() => kernel.route(ok, { throttle: 'uploads' })).toThrow('HTTP kernel is disposed.');
		} finally {
			store.dispose();
		}
	});
});

describe('defineThrottles', () => {
	test('returns a frozen copy of valid limits', () => {
		const source = { uploads: { maxAttempts: 5, decaySeconds: 60 } };

		const defined = defineThrottles(source);

		source.uploads.maxAttempts = 50;
		expect(defined).toEqual({ uploads: { maxAttempts: 5, decaySeconds: 60 } });
		expect(Object.isFrozen(defined)).toBe(true);
		expect(Object.isFrozen(defined.uploads)).toBe(true);
	});

	test('rejects built-in names, malformed names, malformed limits and malformed maps', () => {
		const limit = { maxAttempts: 1, decaySeconds: 1 };

		for (const name of ['login', 'register']) {
			expect(() => defineThrottles({ [name]: limit })).toThrow(
				`The "${name}" throttle is built in and cannot be redefined.`,
			);
		}

		for (const name of ['', 'Uploads', '1uploads', 'up:loads', 'up loads', 'a'.repeat(49)]) {
			expect(() => defineThrottles({ [name]: limit })).toThrow(
				`Invalid throttle name ${JSON.stringify(name)}`,
			);
		}

		for (const value of [
			{ maxAttempts: 0, decaySeconds: 1 },
			{ maxAttempts: 1, decaySeconds: 0 },
			{ maxAttempts: -1, decaySeconds: 1 },
			{ maxAttempts: 1.5, decaySeconds: 1 },
			{ maxAttempts: '5', decaySeconds: 1 },
			{ maxAttempts: Number.NaN, decaySeconds: 1 },
			{ decaySeconds: 1 },
			null,
			'5/minute',
		]) {
			expect(() => defineThrottles({ uploads: value as never })).toThrow(
				'Throttle "uploads" needs positive whole numbers for maxAttempts and decaySeconds.',
			);
		}

		expect(() =>
			defineThrottles({ uploads: { maxAttempts: 1, decaySeconds: 25 * 86_400 } }),
		).toThrow('Throttle decaySeconds must be a finite window of at most 24 days.');

		for (const map of [null, [], 'uploads']) {
			expect(() => defineThrottles(map as never)).toThrow(
				'Named throttles must be an object of limits.',
			);
		}
	});
});
