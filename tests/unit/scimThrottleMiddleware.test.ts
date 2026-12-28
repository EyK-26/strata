import { describe, expect, test } from 'bun:test';

import { createMemoryThrottleStore } from '#core/http/memoryThrottleMiddleware';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { createScimThrottleMiddleware } from '#core/http/scimThrottleMiddleware';
import { runWithWorkspace } from '#core/workspace/workspaceContext';

import { restoreEnvVar } from '../helpers/restoreEnv';
import { scimOverRedis } from '../helpers/scimThrottle';

describe('createScimThrottleMiddleware', () => {
	test('bounds distinct local credentials without evicting lockouts', async () => {
		const store = createMemoryThrottleStore({ maxBuckets: 1 });

		let closed = false;

		const middleware = createScimThrottleMiddleware({
			store,
			maxAttempts: 1,
			decaySeconds: 60,
			resolveWorkspace: () => 1,
			closed: () => closed,
		});

		const request = (secret: string) =>
			new Request('http://example.test/scim/v2/Users', {
				headers: { authorization: `Bearer ${secret}` },
			});

		const next = async () => new Response('ok');

		expect((await middleware(request('one'), next)).status).toBe(200);
		expect((await middleware(request('two'), next)).status).toBe(503);
		expect((await middleware(request('one'), next)).status).toBe(429);
		closed = true;
		expect((await middleware(request('one'), next)).status).toBe(503);
		expect(() =>
			createScimThrottleMiddleware({ store, maxAttempts: -1, decaySeconds: 60 }),
		).toThrow('limit');
		store.dispose();
	});

	test('answers a limited client in the SCIM format', async () => {
		const middleware = createScimThrottleMiddleware({
			store: createMemoryThrottleStore(),
			maxAttempts: 2,
			decaySeconds: 60,
		});

		const next = async () => Response.json({ ok: true });

		const request = new Request('http://example.test/scim/v2/Users', {
			headers: { authorization: 'bEaReR scim-memory-throttle-token' },
		});

		expect((await middleware(request, next)).status).toBe(200);
		expect((await middleware(request, next)).status).toBe(200);

		const blocked = await middleware(request, next);

		expect(blocked.status).toBe(429);
		expect(blocked.headers.get('content-type')).toBe('application/scim+json');
		expect(await blocked.json()).toEqual({
			schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
			detail: 'Too many SCIM requests.',
			status: '429',
		});
		expect(blocked.headers.get('retry-after')).toBe('60');
	});

	test('keeps separate memory buckets per issued credential', async () => {
		const middleware = createScimThrottleMiddleware({
			store: createMemoryThrottleStore(),
			maxAttempts: 1,
			decaySeconds: 60,
			resolveWorkspace: (token) => (token.startsWith('scim-bucket-') ? 1 : null),
		});

		const next = async () => Response.json({ ok: true });

		const first = new Request('http://example.test/scim/v2/Users', {
			headers: { authorization: 'Bearer scim-bucket-one-token' },
		});

		const second = new Request('http://example.test/scim/v2/Users', {
			headers: { authorization: 'Bearer scim-bucket-two-token' },
		});

		expect((await middleware(first, next)).status).toBe(200);
		expect((await middleware(second, next)).status).toBe(200);
		expect((await middleware(first, next)).status).toBe(429);
		expect((await middleware(second, next)).status).toBe(429);
	});
	test('counts unissued credentials under the client address, never per guess', async () => {
		const store = createMemoryThrottleStore({ maxBuckets: 3 });

		const middleware = createScimThrottleMiddleware({
			store,
			maxAttempts: 3,
			decaySeconds: 60,
			resolveWorkspace: (token) => (token === 'issued-scim-token' ? 7 : null),
		});

		const next = async () => new Response('ok');

		const from = (ipAddress: string, authorization?: string) =>
			runWithRequestMeta({ requestId: 'scim-guess', ipAddress, userAgent: null }, () =>
				middleware(
					new Request('http://example.test/scim/v2/Users', {
						headers: authorization ? { authorization } : {},
					}),
					next,
				),
			);

		try {
			// Three guesses from one address use one bucket; the fourth is limited.
			const guesses = [];

			for (let attempt = 0; attempt < 4; attempt++) {
				guesses.push((await from('203.0.113.9', `Bearer guess-${attempt}`)).status);
			}

			expect(guesses).toEqual([200, 200, 200, 429]);
			// A missing token is the same unauthenticated class as a guessed one.
			expect((await from('203.0.113.9')).status).toBe(429);
			expect(store.stats().retainedBuckets).toBe(1);
			// Another address and the issued credential each keep their own bucket.
			expect((await from('198.51.100.4', 'Bearer guess-99')).status).toBe(200);
			expect((await from('203.0.113.9', 'Bearer issued-scim-token')).status).toBe(200);
			expect(store.stats().retainedBuckets).toBe(3);
		} finally {
			store.dispose();
		}
	});
});

describe('SCIM distributed failure contracts', () => {
	test('pre-auth buckets use the trusted SCIM token workspace rather than surrounding scope', async () => {
		const previous = process.env.SCIM_WORKSPACE_TOKENS;

		process.env.SCIM_WORKSPACE_TOKENS = '2:trusted-token';
		const counts = new Map<string, number>();

		const keys: string[] = [];

		const throttle = scimOverRedis({
			redisUrl: 'unused',
			resolveWorkspace: (token) => (token === 'trusted-token' ? 2 : null),
			maxAttempts: 1,
			decaySeconds: 60,
			redisClient: {
				send: async (_command, args) => {
					const key = args[2] ?? '';

					keys.push(key);
					const count = (counts.get(key) ?? 0) + 1;

					counts.set(key, count);

					return count;
				},
			},
		});

		const request = new Request('http://example.test/scim/v2/Users', {
			headers: { authorization: 'Bearer trusted-token' },
		});

		try {
			for (const id of [1, 3]) {
				const response = await runWithWorkspace({ id, slug: 'surrounding' }, () =>
					throttle(request, async () => new Response('ok')),
				);

				expect(response.status).toBe(id === 1 ? 200 : 429);
			}

			expect(keys[0]).toBe(keys[1]);
		} finally {
			throttle.dispose();
			restoreEnvVar('SCIM_WORKSPACE_TOKENS', previous);
		}
	});

	test('failed, malformed and stalled stores return a safe 503 without local fallback', async () => {
		for (const send of [
			async () => {
				throw new Error('private Redis credentials');
			},
			async () => 'invalid',
			async () => new Promise<never>(() => {}),
		]) {
			const throttle = scimOverRedis({
				redisUrl: 'unused',
				redisClient: { send },
				commandTimeoutMs: 5,
				maxAttempts: 120,
				decaySeconds: 60,
			});

			for (let i = 0; i < 2; i++) {
				const response = await throttle(
					new Request('http://example.test/scim/v2/Users'),
					async () => {
						throw new Error('must not admit');
					},
				);

				expect(response.status).toBe(503);
				expect(response.headers.get('retry-after')).toBe('1');
				expect(await response.text()).not.toContain('private');
			}

			throttle.dispose();
		}
	});

	test('handler failures remain business errors, and zero quotas block the first request', async () => {
		const options = {
			redisUrl: 'unused',
			redisClient: { send: async () => 1 },
			maxAttempts: 1,
			decaySeconds: 60,
		};

		const throttle = scimOverRedis(options);

		await expect(
			throttle(new Request('http://example.test/scim/v2/Users'), async () => {
				throw new Error('business');
			}),
		).rejects.toThrow('business');
		const deny = scimOverRedis({ ...options, maxAttempts: 0 });

		expect(
			(
				await deny(
					new Request('http://example.test/scim/v2/Users'),
					async () => new Response('bypass'),
				)
			).status,
		).toBe(429);
		throttle.dispose();
		deny.dispose();
	});
});

test('SCIM routes share the application throttle store, and a closed one counts nothing', async () => {
	const store = createMemoryThrottleStore({ maxBuckets: 5 });

	const closed = { first: false };

	const first = createScimThrottleMiddleware({
		store,
		maxAttempts: 2,
		decaySeconds: 60,
		closed: () => closed.first,
	});

	const second = createScimThrottleMiddleware({ store, maxAttempts: 2, decaySeconds: 60 });

	const request = new Request('http://example.test/scim/v2/Users', {
		headers: { authorization: 'Bearer shared-application-store' },
	});

	try {
		expect((await first(request, async () => new Response('ok'))).status).toBe(200);
		closed.first = true;
		expect((await first(request, async () => new Response('bypass'))).status).toBe(503);
		expect(store.stats().disposed).toBe(false);
		expect((await second(request, async () => new Response('ok'))).status).toBe(200);
		expect((await second(request, async () => new Response('ok'))).status).toBe(429);
	} finally {
		store.dispose();
	}
});
