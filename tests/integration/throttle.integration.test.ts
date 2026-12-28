import { describe, expect, spyOn, test } from 'bun:test';

import { RedisClient } from 'bun';

import { createMemoryThrottleStore } from '#core/http/memoryThrottleMiddleware';
import {
	createRedisThrottleConsumer,
	createRedisThrottleStore,
} from '#core/http/redisThrottleStore';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import {
	createScimThrottleMiddleware,
	resolveScimIdentity,
} from '#core/http/scimThrottleMiddleware';
import { redisThrottleKey } from '#core/http/throttleMiddleware';
import { runWithLogger } from '#core/logging/logger';
import type { JobContext } from '#core/queue/job';
import { rateLimited } from '#core/queue/job';
import { JOB_THROTTLE_TOKEN } from '#core/queue/jobMiddleware';
import { currentWorkspace, runWithWorkspace } from '#core/workspace/workspaceContext';

import {
	assertCredentialReservations,
	assertSeparateCredentialPurposes,
} from '../helpers/credentialReservationContract';
import { startScriptedRedis } from '../helpers/scriptedRedisServer';
import { createThrottleMiddleware } from '../helpers/throttleMiddleware';

const redisUrl = process.env.REDIS_URL?.trim() ?? '';

const describeRedis = redisUrl ? describe : describe.skip;

describeRedis('job quotas', () => {
	test.each([
		['memory', () => createMemoryThrottleStore()],
		['Redis', () => createRedisThrottleStore({ redisUrl })],
	])('two windows on one key count separately in the %s store', async (_name, createStore) => {
		const store = createStore();

		const key = crypto.randomUUID();

		const windows = [1, 60].map((decaySeconds) =>
			rateLimited({ key, maxAttempts: 2, decaySeconds }),
		);

		const input = {
			name: 'report',
			payload: {},
			context: {
				services: {
					resolve: (token: unknown) => (token === JOB_THROTTLE_TOKEN ? store : undefined),
				},
			} as unknown as JobContext,
		};

		const attempt = async () => {
			for (const window of windows) {
				await window(input, async () => {});
			}
		};

		try {
			await attempt();
			await attempt();
			await expect(attempt()).rejects.toThrow('quota');
		} finally {
			store.dispose();
		}
	});
});

describeRedis('atomic distributed throttles', () => {
	test('Redis credential reservations refund only their original window', async () => {
		const client = new RedisClient(redisUrl);

		const namespace = `credential-reservation-${crypto.randomUUID()}`;

		const store = createRedisThrottleStore({ redisUrl });

		try {
			await assertCredentialReservations(
				store,
				async (pairKey) => {
					expect(await client.send('PEXPIREAT', [pairKey, '1'])).toBe(1);
				},
				namespace,
			);
		} finally {
			const keys: string[] = await client.send('KEYS', [`${namespace}:*`]);

			if (keys.length > 0) {
				await client.send('DEL', keys);
			}

			store.dispose();
			client.close();
		}
	});

	test('Redis login and recovery purposes keep separate budgets', async () => {
		const client = new RedisClient(redisUrl);

		const namespace = `credential-purposes-${crypto.randomUUID()}`;

		const store = createRedisThrottleStore({ redisUrl });

		try {
			await assertSeparateCredentialPurposes(store, namespace);
		} finally {
			const keys: string[] = await client.send('KEYS', [`${namespace}:*`]);

			if (keys.length > 0) {
				await client.send('DEL', keys);
			}

			store.dispose();
			client.close();
		}
	});

	test('three independent clients enforce one route bucket and retain a TTL', async () => {
		const clients = [
			new RedisClient(redisUrl),
			new RedisClient(redisUrl),
			new RedisClient(redisUrl),
		] as const;

		const prefix = `throttle-test-${crypto.randomUUID()}`;

		const request = new Request('http://example.test/orders/some-slug');

		const meta = { ipAddress: '203.0.113.60', userAgent: null, routeTemplate: '/orders/:slug' };

		const key = await runWithRequestMeta(meta, () =>
			redisThrottleKey(request, prefix, meta.ipAddress),
		);

		try {
			const middleware = clients.map((redisClient) =>
				createThrottleMiddleware({
					redisUrl,
					redisClient,
					keyPrefix: prefix,
					maxAttempts: 7,
					decaySeconds: 60,
				}),
			);

			const responses = await runWithRequestMeta(meta, () =>
				Promise.all(
					Array.from({ length: 100 }, (_, index) =>
						middleware[index % 3]?.(request, async () => new Response('allowed')),
					),
				),
			);

			expect(responses.filter((response) => response?.status === 200)).toHaveLength(7);
			expect(responses.filter((response) => response?.status === 429)).toHaveLength(93);
			expect(Number(await clients[0].get(key))).toBe(100);
			const ttl = Number(await clients[0].send('PTTL', [key]));

			expect(ttl).toBeGreaterThan(0);
			expect(ttl).toBeLessThanOrEqual(60_000);
			await clients[0].set(key, '4'); // A counter left without an expiry.
			expect(
				await createRedisThrottleConsumer({ redisUrl, redisClient: clients[1] })(key, 60),
			).toBe(5);
			expect(Number(await clients[0].send('PTTL', [key]))).toBeGreaterThan(0);
		} finally {
			await clients[0].del(key);
			for (const client of clients) {
				client.close();
			}
		}
	});

	test('application quotas remain workspace-isolated across three Redis clients', async () => {
		const clients = [
			new RedisClient(redisUrl),
			new RedisClient(redisUrl),
			new RedisClient(redisUrl),
		] as const;

		const prefix = `quota-test-${crypto.randomUUID()}`;

		const request = new Request('http://example.test/resources/42', {
			headers: { accept: 'application/json' },
		});

		const meta = { ipAddress: '203.0.113.60', userAgent: null, routeTemplate: '/resources/:id' };

		const keys: string[] = [];

		try {
			const middleware = clients.map((redisClient) =>
				createThrottleMiddleware({
					redisUrl,
					redisClient,
					keyPrefix: prefix,
					maxAttempts: 1,
					decaySeconds: 60,
					quotaPolicy: ({ workspace, maxAttempts }) =>
						workspace?.metadata?.entitlement === 'campus' ? 7 : maxAttempts,
				}),
			);

			const responses = await Promise.all(
				['campus', 'unknown'].map((entitlement, index) =>
					runWithWorkspace({ id: index + 1, slug: entitlement, metadata: { entitlement } }, () =>
						runWithRequestMeta(meta, async () => {
							keys.push(redisThrottleKey(request, prefix, meta.ipAddress));

							return await Promise.all(
								Array.from({ length: 30 }, (_, i) =>
									middleware[i % 3]?.(request, async () => new Response('ok')),
								),
							);
						}),
					),
				),
			);

			expect(responses[0]?.filter((r) => r?.status === 200)).toHaveLength(7);
			expect(responses[1]?.filter((r) => r?.status === 200)).toHaveLength(1);
			expect(new Set(keys).size).toBe(2);
			for (const key of keys) {
				expect(Number(await clients[0].get(key))).toBe(30);
				expect(Number(await clients[0].send('PTTL', [key]))).toBeGreaterThan(0);
			}
		} finally {
			for (const key of keys) {
				await clients[0].del(key);
			}

			for (const client of clients) {
				client.close();
			}
		}
	});

	test('an unavailable Redis returns 503 and never admits a request', async () => {
		const middleware = createThrottleMiddleware({
			redisUrl: 'redis://127.0.0.1:1',
			maxAttempts: 100,
			decaySeconds: 60,
			commandTimeoutMs: 50,
		});

		for (let attempt = 0; attempt < 2; attempt += 1) {
			const response = await middleware(new Request('http://example.test/auth/login'), async () => {
				throw new Error('must not admit');
			});

			expect(response?.status).toBe(503);
		}
	});

	/** A limit on a Redis that answers while `answers` says so, and what its application logs. */
	async function throttleOn(
		answers: () => boolean,
		work: (
			requests: () => Promise<(number | undefined)[]>,
			middleware: ReturnType<typeof createThrottleMiddleware>,
		) => Promise<void>,
	): Promise<unknown[]> {
		const server = startScriptedRedis(([name]) =>
			name === 'HELLO' || answers() ? ':1\r\n' : undefined,
		);

		const middleware = createThrottleMiddleware({
			redisUrl: server.url,
			maxAttempts: 100,
			decaySeconds: 60,
			commandTimeoutMs: 50,
		});

		const lines: unknown[] = [];

		const write = (message: string, fields?: object) => {
			lines.push({ message, ...fields });
		};

		const requests = async () =>
			await Promise.all(
				Array.from({ length: 3 }, async () => {
					const response = await middleware(
						new Request('http://example.test/'),
						async () => new Response(),
					);

					return response?.status;
				}),
			);

		try {
			await runWithLogger({ debug: write, info: write, warn: write, error: write }, () =>
				work(requests, middleware),
			);
		} finally {
			middleware.dispose();
			server.stop();
		}

		return lines;
	}

	test('the log tells once that Redis does not answer, and once that it does again', async () => {
		let answers = true;

		const lines = await throttleOn(
			() => answers,
			async (requests) => {
				expect(await requests()).toEqual([200, 200, 200]);
				answers = false;
				expect(await requests()).toEqual([503, 503, 503]);
				expect(await requests()).toEqual([503, 503, 503]);
				answers = true;
				expect(await requests()).toEqual([200, 200, 200]);
			},
		);

		expect(lines).toEqual([
			{
				message: 'Throttle Redis is unavailable',
				outages: 1,
				errorName: 'Error',
				codes: ['ERR_REDIS_CONNECTION_TIMEOUT'],
			},
			{ message: 'Throttle Redis is available again', outages: 1 },
		]);
	});

	test('a request that ends with its application reports no outage', async () => {
		const lines = await throttleOn(
			() => false,
			async (requests, middleware) => {
				const pending = requests();

				middleware.dispose();
				expect(await pending).toEqual([503, 503, 503]);
			},
		);

		expect(lines).toEqual([]);
	});
});

describeRedis('SCIM atomic ownership', () => {
	test('three clients share SCIM admission with TTL repair and isolated workspace/route buckets', async () => {
		const clients = [
			new RedisClient(redisUrl),
			new RedisClient(redisUrl),
			new RedisClient(redisUrl),
		] as const;

		const prefix = `scim-test-${crypto.randomUUID()}`;

		const meta = {
			ipAddress: '203.0.113.62',
			userAgent: null,
			routeTemplate: '/scim/v2/Users/:id',
		};

		const request = new Request('http://example.test/scim/v2/Users/42', {
			headers: { authorization: 'Bearer private-scim-key' },
		});

		const keys: string[] = [];

		const throttles = clients.map((redisClient) =>
			createScimThrottleMiddleware({
				store: createRedisThrottleStore({ redisUrl, redisClient }),
				namespace: prefix,
				maxAttempts: 7,
				decaySeconds: 60,
				// Explicit trusted adapter: the test establishes each workspace scope before admission.
				resolveWorkspace: (token) =>
					token === 'private-scim-key' ? (currentWorkspace()?.id ?? null) : null,
			}),
		);

		try {
			await runWithWorkspace({ id: 1, slug: 'one' }, () =>
				runWithRequestMeta(meta, async () => {
					const { identity } = resolveScimIdentity(request, () => 1);

					const key = redisThrottleKey(request, 'scim-throttle', identity, undefined, prefix);

					keys.push(key);
					const responses = await Promise.all(
						Array.from({ length: 100 }, (_, i) =>
							throttles[i % 3]?.(request, async () => new Response('ok')),
						),
					);

					expect(responses.filter((r) => r?.status === 200)).toHaveLength(7);
					expect(Number(await clients[0].get(key))).toBe(100);
					expect(Number(await clients[0].send('PTTL', [key]))).toBeGreaterThan(0);
					expect(key).not.toContain('private');
					await clients[0].set(key, '7');
					expect((await throttles[1]?.(request, async () => new Response('bypass')))?.status).toBe(
						429,
					);
					expect(Number(await clients[0].send('PTTL', [key]))).toBeGreaterThan(0);
				}),
			);
			for (const [id, routeTemplate] of [
				[2, meta.routeTemplate],
				[1, '/scim/v2/Groups/:id'],
			] as const) {
				await runWithWorkspace({ id, slug: 'other' }, () =>
					runWithRequestMeta({ ...meta, routeTemplate }, async () => {
						keys.push(
							redisThrottleKey(
								request,
								'scim-throttle',
								resolveScimIdentity(request, () => id).identity,
								undefined,
								prefix,
							),
						);
						expect((await throttles[0]?.(request, async () => new Response('ok')))?.status).toBe(
							200,
						);
					}),
				);
			}

			expect(new Set(keys).size).toBe(3);
			expect(await clients[0].ping()).toBe('PONG');
		} finally {
			for (const key of keys) {
				await clients[0].del(key);
			}

			for (const client of clients) {
				client.close();
			}
		}
	});

	test('SCIM outages fail closed on successive attempts and disposal', async () => {
		let closed = false;

		const throttle = createScimThrottleMiddleware({
			closed: () => closed,
			store: createRedisThrottleStore({ redisUrl: 'redis://127.0.0.1:1', commandTimeoutMs: 50 }),
			maxAttempts: 120,
			decaySeconds: 60,
		});

		for (let i = 0; i < 2; i++) {
			expect(
				(
					await throttle(
						new Request('http://example.test/scim/v2/Users'),
						async () => new Response('bypass'),
					)
				).status,
			).toBe(503);
		}

		closed = true;
		expect(
			(
				await throttle(
					new Request('http://example.test/scim/v2/Users'),
					async () => new Response('bypass'),
				)
			).status,
		).toBe(503);
	});

	test('owned Redis connections close once and disposed consumers cannot reconnect', async () => {
		const close = spyOn(RedisClient.prototype, 'close');

		const consumer = createRedisThrottleConsumer({ redisUrl });

		const key = `owned-throttle-${crypto.randomUUID()}`;

		const inspector = new RedisClient(redisUrl);

		try {
			expect(await consumer(key, 60)).toBe(1);
			consumer.dispose();
			consumer.dispose();
			expect(close).toHaveBeenCalledTimes(1);
			await expect(consumer(key, 60)).rejects.toThrow('disposed');
			expect(close).toHaveBeenCalledTimes(1);
			expect(await inspector.get(key)).toBe('1');
		} finally {
			consumer.dispose();
			close.mockRestore();
			await inspector.del(key);
			inspector.close();
		}
	});
});

describe('pending owned connection teardown', () => {
	test('disposal cancels an actual stalled socket and permanently prevents reconnects', async () => {
		let accepted = 0;

		let commandStarted: () => void = () => {};

		let disconnected: () => void = () => {};

		const started = new Promise<void>((resolve) => {
			commandStarted = resolve;
		});

		const closed = new Promise<void>((resolve) => {
			disconnected = resolve;
		});

		const server = Bun.listen({
			hostname: '127.0.0.1',
			port: 0,
			socket: {
				open() {
					accepted++;
				},
				data() {
					commandStarted();
				}, // Intentionally withhold every Redis response.
				close() {
					disconnected();
				},
			},
		});

		const consumer = createRedisThrottleConsumer({
			redisUrl: `redis://127.0.0.1:${server.port}`,
			commandTimeoutMs: 1000,
		});

		const result = consumer('stalled-owned', 60).then(
			() => null,
			(error: unknown) => error,
		);

		let timeout: ReturnType<typeof setTimeout> | undefined;

		const deadline = new Promise<never>((_resolve, reject) => {
			timeout = setTimeout(() => reject(new Error('Socket teardown did not finish')), 2000);
		});

		try {
			await Promise.race([started, deadline]);
			consumer.dispose();
			expect(String(await result)).toContain('disposed');
			await Promise.race([closed, deadline]);
			await expect(consumer('closed', 60)).rejects.toThrow('disposed');
			expect(accepted).toBe(1);
		} finally {
			clearTimeout(timeout);
			consumer.dispose();
			server.stop(true);
		}
	});
});
