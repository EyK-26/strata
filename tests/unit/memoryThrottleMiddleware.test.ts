import { describe, expect, test } from 'bun:test';

import { runWithAuthUser } from '#core/auth/authContext';
import { createMemoryThrottleStore } from '#core/http/memoryThrottleMiddleware';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { runWithWorkspace } from '#core/workspace/workspaceContext';

import { createMemoryThrottleMiddleware } from '../helpers/memoryThrottle';
import { restoreEnvVar } from '../helpers/restoreEnv';

test('a disposed memory throttle cannot reserve a previously unseen partition', async () => {
	const store = createMemoryThrottleStore({ now: () => 0 });

	store.dispose();
	await expect(
		store.reserve?.('late', { scope: 'new-scope', maxAttempts: 1, decaySeconds: 30 }),
	).resolves.toBe('unavailable');
	expect(store.stats()).toEqual({ disposed: true, retainedBuckets: 0, prunedOnLastConsume: 0 });
});

describe('createMemoryThrottleMiddleware', () => {
	test('allows requests until the attempt limit is exceeded', async () => {
		const middleware = createMemoryThrottleMiddleware({
			maxAttempts: 2,
			decaySeconds: 60,
			keyPrefix: 'test-throttle-a:',
		});

		const next = async () => Response.json({ ok: true });

		const request = new Request('https://example.test/api/v1/resource');

		expect((await middleware(request, next)).status).toBe(200);
		expect((await middleware(request, next)).status).toBe(200);

		const blocked = await middleware(request, next);

		expect(blocked.status).toBe(429);
		expect(await blocked.json()).toEqual({
			code: 'too_many_requests',
			error: 'Too many requests.',
		});
		expect(blocked.headers.get('retry-after')).toBe('60');
	});

	test('resets the bucket after the decay window', async () => {
		const middleware = createMemoryThrottleMiddleware({
			maxAttempts: 1,
			decaySeconds: 0,
			keyPrefix: 'test-throttle-b:',
		});

		const next = async () => Response.json({ ok: true });

		const request = new Request('https://example.test/api/v1/reset');

		expect((await middleware(request, next)).status).toBe(200);
		expect((await middleware(request, next)).status).toBe(200);
	});

	test('keys the resolved client address; forged bearer values share the guest bucket', async () => {
		const middleware = createMemoryThrottleMiddleware({
			maxAttempts: 1,
			decaySeconds: 60,
			keyPrefix: 'test-throttle-c:',
		});

		const next = async () => Response.json({ ok: true });

		const from = (ipAddress: string | null, request: Request) =>
			runWithRequestMeta({ ipAddress, userAgent: null }, () => middleware(request, next));

		const plain = new Request('https://example.test/api/v1/ip');

		const forged = new Request('https://example.test/api/v1/ip', {
			headers: { authorization: 'Bearer secret-token-value' },
		});

		expect((await from('203.0.113.10', plain)).status).toBe(200);
		expect((await from('198.51.100.7', forged)).status).toBe(200);
		expect((await from('198.51.100.7', plain)).status).toBe(429);
		expect((await from('203.0.113.10', forged)).status).toBe(429);
	});

	test('uses the default key prefix when none is provided', async () => {
		const middleware = createMemoryThrottleMiddleware({
			maxAttempts: 1,
			decaySeconds: 60,
		});

		const next = async () => Response.json({ ok: true });

		const request = new Request('https://example.test/api/v1/default-prefix', {
			headers: { authorization: 'Bearer default-prefix-token' },
		});

		expect((await middleware(request, next)).status).toBe(200);
		expect((await middleware(request, next)).status).toBe(429);
	});

	test('isolates buckets per middleware instance', async () => {
		const first = createMemoryThrottleMiddleware({
			maxAttempts: 1,
			decaySeconds: 60,
			keyPrefix: 'test-throttle-isolated:',
		});

		const second = createMemoryThrottleMiddleware({
			maxAttempts: 1,
			decaySeconds: 60,
			keyPrefix: 'test-throttle-isolated:',
		});

		const next = async () => Response.json({ ok: true });

		const request = new Request('https://example.test/api/v1/isolated');

		expect((await first(request, next)).status).toBe(200);
		expect((await first(request, next)).status).toBe(429);
		expect((await second(request, next)).status).toBe(200);
	});

	test('an injected monotonic clock expires only this middleware window', async () => {
		let now = 0;

		const middleware = createMemoryThrottleMiddleware({
			maxAttempts: 1,
			decaySeconds: 60,
			keyPrefix: 'test-throttle-reset:',
			now: () => now,
		});

		const next = async () => Response.json({ ok: true });

		const request = new Request('https://example.test/api/v1/reset-seams');

		expect((await middleware(request, next)).status).toBe(200);
		expect((await middleware(request, next)).status).toBe(429);

		now += 60_000;

		expect((await middleware(request, next)).status).toBe(200);
	});

	test('returns an HTML 429 when the request prefers HTML views', async () => {
		const previous = process.env.FRONTEND_MODE;

		process.env.FRONTEND_MODE = 'react';

		try {
			const middleware = createMemoryThrottleMiddleware({
				maxAttempts: 1,
				decaySeconds: 60,
				keyPrefix: 'test-throttle-html:',
			});

			const next = async () => Response.json({ ok: true });

			const request = new Request('https://example.test/login', {
				headers: { accept: 'text/html' },
			});

			expect((await middleware(request, next)).status).toBe(200);

			const blocked = await runWithRequestMeta(
				{ ipAddress: null, userAgent: null, viewsEnabled: true },
				() => middleware(request, next),
			);

			expect(blocked.status).toBe(429);
			expect(blocked.headers.get('content-type')).toContain('text/html');
			expect(await blocked.text()).toContain('Too many requests.');
			expect(blocked.headers.get('retry-after')).toBe('60');
		} finally {
			restoreEnvVar('FRONTEND_MODE', previous);
		}
	});
});

describe('bounded middleware admission', () => {
	test('concurrent admissions enforce one fixed window without counter races', async () => {
		const middleware = createMemoryThrottleMiddleware({ maxAttempts: 7, decaySeconds: 60 });

		const responses = await Promise.all(
			Array.from({ length: 100 }, () =>
				middleware(
					new Request('https://example.test/a', { headers: { accept: 'application/json' } }),
					async () => {
						await Promise.resolve();

						return new Response('ok');
					},
				),
			),
		);

		expect(responses.filter((r) => r.status === 200)).toHaveLength(7);
		expect(responses.filter((r) => r.status === 429)).toHaveLength(93);
		expect(middleware.stats().retainedBuckets).toBe(1);
		middleware.dispose();
	});

	test('registered templates, method, workspace and verified token identities determine local buckets', async () => {
		const middleware = createMemoryThrottleMiddleware({ maxAttempts: 1, decaySeconds: 60 });

		const next = async () => new Response('ok');

		const invoke = (
			id: number,
			token: number,
			method = 'GET',
			path = 'a',
			routeTemplate = '/items/:id',
		) =>
			runWithWorkspace({ id, slug: 'workspace' }, () =>
				runWithAuthUser(
					{ isActive: true, authVersion: 0, id: 1, role: 'member', tokenId: token },
					() =>
						runWithRequestMeta({ ipAddress: null, userAgent: null, routeTemplate }, () =>
							middleware(
								new Request(`https://example.test/items/${path}`, {
									method,
									headers: { accept: 'application/json' },
								}),
								next,
							),
						),
				),
			);

		expect((await invoke(1, 1)).status).toBe(200);
		expect((await invoke(1, 1, 'GET', 'b')).status).toBe(429);
		expect((await invoke(2, 1)).status).toBe(200);
		expect((await invoke(1, 2)).status).toBe(200);
		expect((await invoke(1, 1, 'POST')).status).toBe(200);
		expect((await invoke(1, 1, 'GET', 'c', '/other/:id')).status).toBe(200);
		middleware.dispose();
	});

	test('unique unknown URLs and forged tokens cannot create buckets or bypass existing limits', async () => {
		const middleware = createMemoryThrottleMiddleware({
			maxAttempts: 1,
			decaySeconds: 60,
			maxBuckets: 2,
		});

		for (let i = 0; i < 1000; i++) {
			const response = await middleware(
				new Request(`https://example.test/unknown-${i}`, {
					headers: { authorization: `Bearer forged-${i}`, accept: 'application/json' },
				}),
				async () => new Response('ok'),
			);

			expect(response.status).toBe(i === 0 ? 200 : 429);
		}

		expect(middleware.stats().retainedBuckets).toBe(1);
		middleware.dispose();
		middleware.dispose();
		expect(middleware.stats().retainedBuckets).toBe(0);
		expect(
			(await middleware(new Request('https://example.test/a'), async () => new Response('bypass')))
				.status,
		).toBe(503);
	});

	test('saturation shares an overflow bucket, invalid policies fail closed, disposal stays local', async () => {
		const first = createMemoryThrottleMiddleware({
			maxAttempts: 1,
			decaySeconds: 60,
			maxBuckets: 1,
			overflow: true,
			overflowIdentities: 2,
		});

		const second = createMemoryThrottleMiddleware({ maxAttempts: 1, decaySeconds: 60 });

		const request = new Request('https://example.test/a', {
			headers: { accept: 'application/json' },
		});

		const next = async () => new Response('ok');

		const asUser = (id: number) =>
			runWithAuthUser(
				{ isActive: true, authVersion: 0, id, role: 'member' },
				async () => (await first(request, next)).status,
			);

		expect((await first(request, next)).status).toBe(200);
		// Later identities share one overflow bucket sized for two identities, never a 503.
		expect([await asUser(2), await asUser(3), await asUser(4)]).toEqual([200, 200, 429]);
		// The live bucket is never evicted, so its lockout holds.
		expect((await first(request, next)).status).toBe(429);
		expect(first.stats().retainedBuckets).toBe(1);
		first.dispose();
		expect((await second(request, next)).status).toBe(200);
		second.dispose();
		for (const [quotaPolicy, status] of [
			[() => 0, 429],
			[() => NaN, 503],
			[
				() => {
					throw new Error('private');
				},
				503,
			],
		] as const) {
			const policy = createMemoryThrottleMiddleware({
				maxAttempts: 1,
				decaySeconds: 60,
				quotaPolicy,
			});

			const response = await policy(request, next);

			expect(response.status).toBe(status);
			policy.dispose();
		}

		expect(() => createMemoryThrottleMiddleware({ maxAttempts: -1, decaySeconds: 60 })).toThrow(
			'maxAttempts',
		);
	});
});
