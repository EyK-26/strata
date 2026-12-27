import { describe, expect, mock, test } from 'bun:test';

import { CORE_AUTH_TOKEN } from '#bootstrap/config';
import { BasicAuthGuard } from '#core/auth/basicAuthGuard';
import { AuthManager } from '#core/auth/guard';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import {
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	type SharedThrottleStore,
} from '#core/contracts/serviceTokens';
import { createDeferredServices } from '#core/contracts/token';
import { createMfaSecretCodec } from '#core/crypto/mfaSecret';
import { createMemoryThrottleStore } from '#core/http/memoryThrottleMiddleware';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import type { ThrottleStore } from '#core/http/throttleMiddleware';

import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { applicationCredentialAdmission } from '../../src/bootstrap/httpThrottles';
import { ServiceContainer } from '../../src/core/contracts/container';
import { runtimeSettings } from '../helpers/runtimeSettings';
import { sharedThrottles } from '../helpers/sharedThrottles';

import { createMockDependencies } from './testHelpers';

const POLICY = {
	namespace: 'credential-regression',
	loginRateLimit: { maxAttempts: 1, decaySeconds: 37 },
	memoryThrottle: {},
};

/** The services of an application whose limits count in `shared`. */
function services(shared: SharedThrottleStore): ServiceContainer {
	const container = new ServiceContainer();

	container.set(APPLICATION_SETTINGS, { ...runtimeSettings(), redisUrl: '' });
	container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, shared);

	return container;
}

const admission = (shared: SharedThrottleStore) =>
	applicationCredentialAdmission(services(shared), POLICY);

const request = () =>
	new Request('https://api.test/basic', {
		headers: { accept: 'application/json' },
	});

const fromAddress = <T>(address: string, work: () => Promise<T>) =>
	runWithRequestMeta({ ipAddress: address, userAgent: null }, work);

async function expectUnavailable(response: Response | undefined) {
	expect(response?.status).toBe(503);
	expect(response?.headers.get('retry-after')).toBe('1');
	expect(await response?.json()).toEqual({
		error: 'Rate limiting is temporarily unavailable.',
		code: 'service_unavailable',
	});
}

describe('the limit of sign-in attempts', () => {
	test('every way to sign in counts one account in the store of the application', async () => {
		const store = createMemoryThrottleStore();

		const shared = sharedThrottles(store);

		const form = admission(shared);

		const basic = admission(shared);

		expect(
			await fromAddress('203.0.113.1', () => form(request(), ' Member@Example.Test ')),
		).toBeUndefined();

		for (const attempt of [form, basic]) {
			const denied = await fromAddress('203.0.113.1', () =>
				attempt(request(), 'member@example.test'),
			);

			expect(denied?.status).toBe(429);
			expect(denied?.headers.get('retry-after')).toBe('37');
		}

		expect(
			await fromAddress('203.0.113.4', () => basic(request(), 'other@example.test')),
		).toBeUndefined();
		store.dispose();
	});

	test('a client past the bucket bound is refused, never given a shared overflow bucket', async () => {
		const store = createMemoryThrottleStore({ maxBuckets: 1 });

		const attempt = admission(sharedThrottles(store));

		expect(await fromAddress('203.0.113.1', () => attempt(request()))).toBeUndefined();
		expect(await fromAddress('203.0.113.2', () => attempt(request()))).toBeDefined();
		store.dispose();
	});

	test('an application without its services, or without a store, refuses rather than verifying credentials', async () => {
		await expectUnavailable(
			await applicationCredentialAdmission(
				createDeferredServices('Not started.').services,
				POLICY,
			)(request()),
		);

		const resolve = mock((): ThrottleStore => {
			throw new Error('Application is closing.');
		});

		await expectUnavailable(await admission({ closed: false, resolve, clear() {} })(request()));
		expect(resolve).toHaveBeenCalledTimes(1);
	});

	test('a successful store reply arriving after the application stopped cannot admit credentials', async () => {
		const entered = Promise.withResolvers<void>();

		const released = Promise.withResolvers<'allowed'>();

		const shared = sharedThrottles({
			async attempt() {
				entered.resolve();

				return await released.promise;
			},
			dispose: () => {},
		});

		const pending = admission(shared)(request());

		await entered.promise;
		shared.close();
		released.resolve('allowed');
		await expectUnavailable(await pending);
	});
});

describe('Basic credential denial through composed API routes', () => {
	for (const decision of ['limited', 'unavailable', 'throw'] as const) {
		test(`a ${decision} credential store stops metadata before account lookup and business work`, async () => {
			const phases: string[] = [];

			const attempts: string[] = [];

			const store: ThrottleStore = {
				async attempt(_key, attempt) {
					attempts.push(attempt.scope);

					if (decision === 'throw') {
						throw new Error('Store details must not reach the response.');
					}

					return decision;
				},
				dispose: mock(() => {}),
			};

			const dependencies = createMockDependencies(services(sharedThrottles(store)));

			const invoke = dependencies.invoke;

			const tracked: PersistenceInvocation = (envelope, work) => {
				phases.push(String(envelope.metadata?.phase));

				return invoke(envelope, work);
			};

			const kernel = createHttpKernel({ ...dependencies, invoke: tracked });

			const findByEmail = mock(async () => null);

			const verifyCredentials = mock(async () => null);

			const guard = new BasicAuthGuard({
				accounts: {
					async findByIdOrThrow() {
						throw new Error('Unexpected account lookup.');
					},
				},
				emailLookup: { findByEmail },
				credentials: { verifyCredentials },
				mfaSecrets: createMfaSecretCodec({}, { required: false }),
				persistRecovery: async () => true,
				credentialAdmission: applicationCredentialAdmission(dependencies.container, POLICY),
			});

			dependencies.container.set(CORE_AUTH_TOKEN, new AuthManager(guard));
			const business = mock(async () => new Response('Must not run.'));

			const route = kernel.route(business, { auth: 'required' });

			const response = await fromAddress('203.0.113.90', async () =>
				route(
					new Request('https://api.test/basic', {
						headers: {
							authorization: `Basic ${btoa('member@example.test:password')}`,
							accept: 'application/json',
						},
					}),
				),
			);

			expect(response.status).toBe(decision === 'limited' ? 429 : 503);
			expect(response.headers.get('retry-after')).toBe(decision === 'limited' ? '37' : '1');
			expect(await response.json()).toEqual({
				code: decision === 'limited' ? 'too_many_requests' : 'service_unavailable',
				error:
					decision === 'limited'
						? 'Too many attempts. Try again later.'
						: 'Rate limiting is temporarily unavailable.',
			});
			expect(phases).toEqual(['metadata']);
			expect(attempts).toEqual(['credential-v3-ip']);
			expect(findByEmail).not.toHaveBeenCalled();
			expect(verifyCredentials).not.toHaveBeenCalled();
			expect(business).not.toHaveBeenCalled();
			expect(store.dispose).not.toHaveBeenCalled();
		});
	}
});
