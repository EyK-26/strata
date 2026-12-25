import { describe, expect, mock, test } from 'bun:test';

import { runWithAuthUser } from '@getstrata/core/auth/authContext';
import {
	consumeRedisThrottle,
	createRedisThrottleConsumer,
	createRedisThrottleStore,
} from '@getstrata/core/http/redisThrottleStore';
import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { createScimThrottleMiddleware } from '@getstrata/core/http/scimThrottleMiddleware';
import {
	createCredentialAdmission,
	createThrottleMiddleware,
	redisThrottleKey,
	resolveThrottleIdentity,
} from '@getstrata/core/http/throttleMiddleware';
import { runWithTenant } from '@getstrata/core/tenant/tenantContext';

import { createLoginThrottleMiddleware } from '../helpers/loginThrottle';

describe('resolveThrottleIdentity', () => {
	test('prefers token id for bearer-authenticated requests', () => {
		const identity = runWithAuthUser(
			{ isActive: true, authVersion: 0, id: 1, role: 'admin', tokenId: 42 },
			() => resolveThrottleIdentity(),
		);

		expect(identity).toBe('token:42');
	});

	test('falls back to user id when no token id is present', () => {
		const identity = runWithAuthUser(
			{ isActive: true, authVersion: 0, id: 7, role: 'member' },
			() => resolveThrottleIdentity(),
		);

		expect(identity).toBe('user:7');
	});

	test('counts guests by the client address the server resolved', async () => {
		const identity = await runWithRequestMeta({ ipAddress: '203.0.113.10', userAgent: null }, () =>
			resolveThrottleIdentity(),
		);

		expect(identity).toBe('203.0.113.10');
	});

	test('never reads x-forwarded-for itself', () => {
		expect(resolveThrottleIdentity()).toBe('unknown');
	});
});

describe('distributed throttle failure boundaries', () => {
	test('a Redis refund names the window Redis counted it in and sends once when repeated', async () => {
		// Another client opened the window, so Redis answers with its token, not this one's.
		const window = '0f1e2d3c-4b5a-4678-9a0b-1c2d3e4f5a6b';

		const send = mock(async (_command: string, args: string[]) => (args.length === 6 ? window : 0));

		const store = createRedisThrottleStore({ redisUrl: 'redis://unused', redisClient: { send } });

		try {
			const refund = await store.reserve?.('account', {
				scope: 'credential',
				maxAttempts: 1,
				decaySeconds: 60,
			});

			expect(refund).toBeFunction();

			if (typeof refund !== 'function') {
				throw new Error('Redis did not reserve the credential attempt.');
			}

			await Promise.all([refund(), refund()]);
			expect(send.mock.calls).toEqual([
				['EVAL', [expect.any(String), '1', 'account', '60000', '1', expect.any(String)]],
				['EVAL', [expect.any(String), '1', 'account', '60000', window]],
			]);
			expect(send.mock.calls[0]?.[1][5]).toMatch(/^[0-9a-f-]{36}$/);
			expect(send.mock.calls[0]?.[1][5]).not.toBe(window);
		} finally {
			store.dispose();
		}
	});

	test('a Redis reservation refuses a limited window and rejects a malformed window', async () => {
		for (const [reply, expected] of [
			[0, 'limited'],
			['0', 'limited'],
			['not-a-window', 'unavailable'],
			[null, 'unavailable'],
			['0F1E2D3C-4B5A-4678-9A0B-1C2D3E4F5A6B', 'unavailable'],
		] as const) {
			const store = createRedisThrottleStore({
				redisUrl: 'redis://unused',
				redisClient: { send: async () => reply },
			});

			try {
				expect(
					await store.reserve?.('account', {
						scope: 'credential',
						maxAttempts: 1,
						decaySeconds: 60,
					}),
				).toBe(expected);
			} finally {
				store.dispose();
			}
		}
	});

	test('a failed Redis reservation reports unavailable without a refund', async () => {
		const send = mock(async () => {
			throw new Error('private Redis backend failure');
		});

		const store = createRedisThrottleStore({ redisUrl: 'redis://unused', redisClient: { send } });

		try {
			expect(
				await store.reserve?.('account', { scope: 'credential', maxAttempts: 1, decaySeconds: 60 }),
			).toBe('unavailable');
			expect(send).toHaveBeenCalledTimes(1);
		} finally {
			store.dispose();
		}
	});

	test('a reserve rejection refunds earlier charges before refusing the request', async () => {
		const refund = mock(async () => {});

		const reserve = mock(async (_key: string, { scope }: { scope: string }) => {
			if (scope === 'credential-v3-ip') {
				return refund;
			}

			throw new Error('private Redis backend failure');
		});

		const attempt = mock(async () => 'allowed' as const);

		const admit = createCredentialAdmission(
			{ attempt, reserve, dispose() {} },
			{ maxAttempts: 1, decaySeconds: 60 },
		);

		const refused = await admit(new Request('https://example.test/login'), 'alice@example.test');

		expect(refused?.status).toBe(503);
		expect(await refused?.text()).not.toContain('private');
		expect(reserve.mock.calls.map(([, { scope }]) => scope)).toEqual([
			'credential-v3-ip',
			'credential-v3-pair',
		]);
		expect(refund).toHaveBeenCalledTimes(1);
		expect(attempt).not.toHaveBeenCalled();
	});

	test('failed, malformed, and stalled stores return 503 without calling the handler', async () => {
		for (const send of [
			async () => {
				throw new Error('redis credential secret');
			},
			async () => 'invalid',
			async () => new Promise<never>(() => {}),
		]) {
			const middleware = createThrottleMiddleware({
				redisUrl: 'redis://unused',
				maxAttempts: 1,
				decaySeconds: 60,
				commandTimeoutMs: 5,
				redisClient: { send },
			});

			let called = false;

			const response = await middleware(new Request('http://example.test/a'), async () => {
				called = true;

				return new Response('bypassed');
			});

			expect(response.status).toBe(503);
			expect(response.headers.get('retry-after')).toBe('1');
			expect(await response.text()).not.toContain('secret');
			expect(called).toBe(false);
		}
	});

	test('does not turn a handler error into a throttle failure', async () => {
		const middleware = createThrottleMiddleware({
			redisUrl: 'redis://unused',
			maxAttempts: 1,
			decaySeconds: 60,
			redisClient: { send: async () => 1 },
		});

		await expect(
			middleware(new Request('http://example.test/a'), async () => {
				throw new Error('business failure');
			}),
		).rejects.toThrow('business failure');
	});

	test('keys registered routes, methods and tenants inside the app namespace without raw identities', async () => {
		const request = new Request('http://example.test/orders/private-slug?secret=hidden');

		const key = await runWithRequestMeta(
			{ ipAddress: null, userAgent: null, routeTemplate: '/orders/:slug' },
			() => redisThrottleKey(request, 'custom', 'private@example.test'),
		);

		expect(key).toStartWith(`${process.env.APP_KEY_PREFIX?.trim() || 'strata'}:custom:`);
		expect(key).not.toContain('private');
		expect(key).not.toContain('hidden');
		const same = await runWithRequestMeta(
			{ ipAddress: null, userAgent: null, routeTemplate: '/orders/:slug' },
			() =>
				redisThrottleKey(
					new Request('http://example.test/orders/other'),
					'custom',
					'private@example.test',
				),
		);

		expect(same).toBe(key);
		const otherMethod = await runWithRequestMeta(
			{ ipAddress: null, userAgent: null, routeTemplate: '/orders/:slug' },
			() =>
				redisThrottleKey(
					new Request(request, { method: 'POST' }),
					'custom',
					'private@example.test',
				),
		);

		expect(otherMethod).not.toBe(key);
		const otherTenant = await runWithTenant({ id: 99, slug: 'other' }, () =>
			runWithRequestMeta({ ipAddress: null, userAgent: null, routeTemplate: '/orders/:slug' }, () =>
				redisThrottleKey(request, 'custom', 'private@example.test'),
			),
		);

		expect(otherTenant).not.toBe(key);
		expect(redisThrottleKey(new Request('http://example.test/unknown-a'), 'custom', 'guest')).toBe(
			redisThrottleKey(new Request('http://example.test/unknown-b'), 'custom', 'guest'),
		);
	});

	test('invalid deadlines/TTLs and invalid counters are rejected', async () => {
		const client = { send: async () => 0 };

		for (const commandTimeoutMs of [0, 1.5, 2_147_483_648]) {
			expect(() => createRedisThrottleConsumer({ redisUrl: 'unused', commandTimeoutMs })).toThrow(
				'Invalid throttle expiry or command timeout.',
			);
		}

		await expect(consumeRedisThrottle(client, 'test', -1)).rejects.toThrow(
			'Invalid throttle expiry',
		);
		await expect(consumeRedisThrottle(client, 'test', Number.MAX_VALUE)).rejects.toThrow(
			'Invalid throttle expiry',
		);
		await expect(consumeRedisThrottle(client, 'test', 1, 0)).rejects.toThrow(
			'Invalid throttle expiry',
		);
		await expect(consumeRedisThrottle(client, 'test', 1)).rejects.toThrow(
			'Invalid throttle store response',
		);
	});
});

describe('application-owned quota policy', () => {
	test('without a quota policy, tenant metadata never changes the limit', async () => {
		for (const plan of ['free', 'pro', 'enterprise', 'custom']) {
			const middleware = createThrottleMiddleware({
				redisUrl: 'redis://unused',
				maxAttempts: 1,
				decaySeconds: 60,
				redisClient: { send: async () => 2 },
			});

			const response = await runWithTenant({ id: 1, slug: 'tenant', metadata: { plan } }, () =>
				middleware(
					new Request('http://example.test/api', { headers: { accept: 'application/json' } }),
					async () => new Response('ok'),
				),
			);

			expect(response.status).toBe(429);
		}
	});

	test('different policies use trusted tenant metadata and registered route identity', async () => {
		for (const entitlement of ['campus', 'unknown']) {
			for (const allowance of [2, 3]) {
				const middleware = createThrottleMiddleware({
					redisUrl: 'redis://unused',
					maxAttempts: 1,
					decaySeconds: 60,
					redisClient: { send: async () => 2 },
					quotaPolicy: (context) => {
						expect(context.identity).toBe('token:42');
						expect(context.routeTemplate).toBe('/orders/:id');
						expect(context.request.method).toBe('GET');

						return context.tenant?.metadata?.entitlement === 'campus'
							? allowance
							: context.maxAttempts;
					},
				});

				const response = await runWithTenant(
					{ id: 9, slug: 'acme', metadata: { entitlement } },
					() =>
						runWithAuthUser(
							{ isActive: true, authVersion: 0, id: 1, role: 'member', tokenId: 42 },
							() =>
								runWithRequestMeta(
									{ ipAddress: null, userAgent: null, routeTemplate: '/orders/:id' },
									() =>
										middleware(
											new Request('http://example.test/orders/123', {
												headers: { accept: 'application/json', 'x-plan': 'campus' },
											}),
											async () => new Response('ok'),
										),
								),
						),
				);

				expect(response.status).toBe(entitlement === 'campus' ? 200 : 429);
			}
		}
	});

	test('broken policy fails closed without accessing Redis or leaking details', async () => {
		for (const quotaPolicy of [
			() => Number.NaN,
			() => Infinity,
			() => -1,
			() => 0.5,
			() => Number.MAX_SAFE_INTEGER + 1,
			() => {
				throw new Error('private policy data');
			},
			(() => undefined) as unknown as () => number,
			(() => null) as unknown as () => number,
			(async () => 10) as unknown as () => number,
		]) {
			let consumed = false;

			const middleware = createThrottleMiddleware({
				redisUrl: 'redis://unused',
				maxAttempts: 1,
				decaySeconds: 60,
				quotaPolicy,
				redisClient: {
					send: async () => {
						consumed = true;

						return 1;
					},
				},
			});

			const response = await middleware(
				new Request('http://example.test/a'),
				async () => new Response('bypass'),
			);

			expect(response.status).toBe(503);
			expect(await response.text()).not.toContain('private');
			expect(consumed).toBe(false);
		}
	});

	test('zero denies access and generous policies cannot bypass store outages', async () => {
		for (const failing of [false, true]) {
			const middleware = createThrottleMiddleware({
				redisUrl: 'redis://unused',
				maxAttempts: 1,
				decaySeconds: 60,
				quotaPolicy: () => (failing ? 999 : 0),
				redisClient: {
					send: async () => {
						if (failing) {
							throw new Error('offline');
						}

						return 1;
					},
				},
			});

			const response = await middleware(
				new Request('http://example.test/a', { headers: { accept: 'application/json' } }),
				async () => new Response('bypass'),
			);

			expect(response.status).toBe(failing ? 503 : 429);
		}

		expect(() =>
			createThrottleMiddleware({ redisUrl: 'unused', maxAttempts: -1, decaySeconds: 60 }),
		).toThrow('maxAttempts');
	});
});

describe('Redis throttle ownership', () => {
	test('a successful Redis command cannot publish an admission after disposal', async () => {
		for (const operation of ['attempt', 'reserve'] as const) {
			const store = createRedisThrottleStore({
				redisUrl: 'redis://unused',
				redisClient: {
					async send() {
						// Queue disposal between the consumer validating the reply and the store publishing it.
						const late = () => queueMicrotask(() => queueMicrotask(() => store.dispose()));

						return {
							valueOf() {
								late();

								return 1;
							},
							toString() {
								late();

								return '0f1e2d3c-4b5a-4678-9a0b-1c2d3e4f5a6b';
							},
						};
					},
				},
			});

			expect(
				await store[operation]?.('late', { scope: 'admission', maxAttempts: 1, decaySeconds: 60 }),
			).toBe('unavailable');
		}
	});

	test('disposal cancels a pending command without closing or reusing an injected client', async () => {
		let calls = 0;

		let closed = 0;

		let complete: (value: number) => void = () => {};

		const client = {
			send: async () => {
				calls++;

				return await new Promise<number>((resolve) => {
					complete = resolve;
				});
			},
			close: () => {
				closed++;
			},
		};

		const consumer = createRedisThrottleConsumer({
			redisUrl: 'unused',
			redisClient: client,
			commandTimeoutMs: 60_000,
		});

		const pending = consumer('key', 60);

		const outcome = pending.then(
			() => null,
			(error: unknown) => error,
		);

		// Disposal before dispatch cancels the command without contacting Redis.
		const early = createRedisThrottleConsumer({ redisUrl: 'unused', redisClient: client });

		const cancelled = early('early', 60);

		early.dispose();
		await expect(cancelled).rejects.toThrow('disposed');
		// Let the scheduled send start before testing disposal of a pending command.
		await Promise.resolve();
		expect(calls).toBe(1);
		consumer.dispose();
		consumer.dispose();
		expect(await outcome).toBeInstanceOf(Error);
		expect(String(await outcome)).toContain('disposed');
		complete(1);
		await expect(consumer('key', 60)).rejects.toThrow('disposed');
		expect(calls).toBe(1);
		expect(closed).toBe(0);
		expect(consumer.isDisposed()).toBe(true);
	});

	test('API, login and SCIM middleware never admit late completion after disposal', async () => {
		for (const factory of [
			createThrottleMiddleware,
			createLoginThrottleMiddleware,
			createScimThrottleMiddleware,
		]) {
			let complete: (value: number) => void = () => {};

			let started: () => void = () => {};

			const entered = new Promise<void>((resolve) => {
				started = resolve;
			});

			const throttle = factory({
				redisUrl: 'unused',
				maxAttempts: 1,
				decaySeconds: 60,
				redisClient: {
					send: async () => {
						started();

						return await new Promise<number>((resolve) => {
							complete = resolve;
						});
					},
				},
			});

			let admitted = false;

			const request = new Request('http://example.test/auth', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ email: 'user@example.test' }),
			});

			const pending = throttle(request, async () => {
				admitted = true;

				return new Response('bypass');
			});

			await entered;
			throttle.dispose();
			complete(1);
			expect((await pending).status).toBe(503);
			expect(admitted).toBe(false);
			expect((await throttle(request, async () => new Response('bypass'))).status).toBe(503);
		}
	});

	test('aborted consumption sends no command', async () => {
		const controller = new AbortController();

		controller.abort();
		await expect(
			consumeRedisThrottle(
				{
					send: async () => {
						throw new Error('must not send');
					},
				},
				'key',
				60,
				1000,
				controller.signal,
			),
		).rejects.toThrow('disposed');
	});

	test('aborting a consumption in flight rejects it and refuses the late reply', async () => {
		const controller = new AbortController();

		const reply = Promise.withResolvers<number>();

		let sent = 0;

		const pending = consumeRedisThrottle(
			{
				send: () => {
					sent++;

					return reply.promise;
				},
			},
			'key',
			60,
			60_000,
			controller.signal,
		);

		await Promise.resolve();
		expect(sent).toBe(1);
		controller.abort();
		reply.resolve(1);
		await expect(pending).rejects.toThrow('Throttle consumer is disposed.');
	});
});
