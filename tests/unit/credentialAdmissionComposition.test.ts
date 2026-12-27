import { describe, expect, mock, test } from 'bun:test';

import { CORE_AUTH_TOKEN } from '#bootstrap/config';
import { BasicAuthGuard } from '#core/auth/basicAuthGuard';
import { AuthManager } from '#core/auth/guard';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import { CORE_HTTP_THROTTLE_STORE_TOKEN } from '#core/contracts/serviceTokens';
import { createMfaSecretCodec } from '#core/crypto/mfaSecret';
import { createMemoryThrottleStore } from '#core/http/memoryThrottleMiddleware';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import type { ThrottleStore } from '#core/http/throttleMiddleware';

import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { HTTP_PERSISTENCE_OPTIONS } from '../../src/bootstrap/httpPersistence';
import { ServiceContainer } from '../../src/core/contracts/container';
import { runtimeSettings } from '../helpers/runtimeSettings';

import { createMockDependencies } from './testHelpers';

function fixture(shared?: { resolve(create: () => ThrottleStore): ThrottleStore }) {
	const container = new ServiceContainer();

	const config = runtimeSettings();

	config.redisUrl = '';
	container.set(APPLICATION_SETTINGS, config);

	if (shared) {
		container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, shared);
	}

	const dependencies = createMockDependencies(container);

	const http = container.resolve(HTTP_PERSISTENCE_OPTIONS);

	container.set(HTTP_PERSISTENCE_OPTIONS, {
		...http,
		responsePolicy: {
			namespace: 'kernel-credential-regression',
			loginRateLimit: { maxAttempts: 1, decaySeconds: 37 },
		},
	});

	return dependencies;
}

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

describe('kernel credential admission ownership', () => {
	test('normalizes accounts, reuses injected admission and leaves the application store open', async () => {
		const store = createMemoryThrottleStore();

		const resolve = mock(() => store);

		const dependencies = fixture({ resolve });

		const first = createHttpKernel(dependencies);

		const second = createHttpKernel(dependencies);

		try {
			expect(
				await fromAddress('203.0.113.1', () =>
					first.admitCredential(request(), ' Member@Example.Test '),
				),
			).toBeUndefined();

			const denied = await fromAddress('203.0.113.1', () =>
				first.admitCredential(request(), 'member@example.test'),
			);

			expect(denied?.status).toBe(429);
			expect(denied?.headers.get('retry-after')).toBe('37');
			expect(
				await fromAddress('203.0.113.1', () =>
					second.admitCredential(request(), 'member@example.test'),
				),
			).toHaveProperty('status', 429);
			expect(resolve).toHaveBeenCalledTimes(2);

			first.dispose();
			await expectUnavailable(await first.admitCredential(request(), 'other@example.test'));
			expect(resolve).toHaveBeenCalledTimes(2);
			expect(store.stats().disposed).toBe(false);
			expect(
				await fromAddress('203.0.113.4', () =>
					second.admitCredential(request(), 'other@example.test'),
				),
			).toBeUndefined();
		} finally {
			first.dispose();
			second.dispose();
			store.dispose();
		}
	});

	test('a client past the bucket bound is refused, never given a shared overflow bucket', async () => {
		const store = createMemoryThrottleStore({ maxBuckets: 1 });

		const kernel = createHttpKernel(fixture({ resolve: () => store }));

		try {
			expect(
				await fromAddress('203.0.113.1', () => kernel.admitCredential(request())),
			).toBeUndefined();
			expect(
				await fromAddress('203.0.113.2', () => kernel.admitCredential(request())),
			).toBeDefined();
		} finally {
			kernel.dispose();
			store.dispose();
		}
	});

	test('an unresolved application store refuses rather than verifying credentials', async () => {
		const resolve = mock((): ThrottleStore => {
			throw new Error('Application is closing.');
		});

		const kernel = createHttpKernel(fixture({ resolve }));

		try {
			await expectUnavailable(await kernel.admitCredential(request()));
			expect(resolve).toHaveBeenCalledTimes(1);
		} finally {
			kernel.dispose();
		}
	});

	test('a successful store reply arriving after disposal cannot admit credentials', async () => {
		const entered = Promise.withResolvers<void>();

		const released = Promise.withResolvers<'allowed'>();

		const store: ThrottleStore = {
			async attempt() {
				entered.resolve();

				return await released.promise;
			},
			dispose: mock(() => {}),
		};

		const kernel = createHttpKernel(fixture({ resolve: () => store }));

		const pending = kernel.admitCredential(request());

		try {
			await entered.promise;
			kernel.dispose();
			released.resolve('allowed');
			await expectUnavailable(await pending);
			expect(store.dispose).not.toHaveBeenCalled();
		} finally {
			released.resolve('allowed');
			await pending;
			kernel.dispose();
		}
	});

	test('a kernel without an injected store owns its credential throttle until disposal', async () => {
		const kernel = createHttpKernel(fixture());

		for (let index = 0; index < 10; index++) {
			expect(await kernel.admitCredential(request(), null)).toBeUndefined();
		}

		expect((await kernel.admitCredential(request(), null))?.status).toBe(429);
		kernel.dispose();
		await expectUnavailable(await kernel.admitCredential(request(), null));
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

			const dependencies = fixture({ resolve: () => store });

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
				credentialAdmission: (input, account) => kernel.admitCredential(input, account),
			});

			dependencies.container.set(CORE_AUTH_TOKEN, new AuthManager(guard));
			const business = mock(async () => new Response('Must not run.'));

			const route = kernel.route(business, { auth: 'required' });

			try {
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
			} finally {
				kernel.dispose();
			}
			expect(store.dispose).not.toHaveBeenCalled();
		});
	}
});
