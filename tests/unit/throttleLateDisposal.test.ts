import { describe, expect, test } from 'bun:test';

import {
	createRedisThrottleConsumer,
	createRedisThrottleStore,
} from '@getstrata/core/http/redisThrottleStore';
import { createScimThrottleMiddleware } from '@getstrata/core/http/scimThrottleMiddleware';
import { createThrottleMiddleware } from '@getstrata/core/http/throttleMiddleware';

import { defined } from '../helpers/defined';

/** Runs `action` after `depth` chained microtask hops, so disposal can land between any two awaits. */
function afterMicrotasks(depth: number, action: () => void): void {
	if (depth === 0) {
		action();

		return;
	}

	queueMicrotask(() => afterMicrotasks(depth - 1, action));
}

const MAX_DEPTH = 12;

describe('throttle disposal racing a successful store reply', () => {
	test('the consumer never reports a count when disposal lands before it is handed back', async () => {
		const outcomes: string[] = [];

		for (let depth = 0; depth <= MAX_DEPTH; depth++) {
			let sends = 0;

			const { promise: disposed, resolve: markDisposed } = Promise.withResolvers<void>();

			const consumer = createRedisThrottleConsumer({
				redisUrl: 'unused',
				redisClient: {
					send: async () => {
						sends++;
						afterMicrotasks(depth, () => {
							consumer.dispose();
							markDisposed();
						});

						return 1;
					},
				},
				commandTimeoutMs: 60_000,
			});

			const outcome = await consumer('key', 60).then(
				(count) => `count:${count}`,
				(error: unknown) => String(error),
			);

			outcomes.push(outcome);
			await disposed;
			expect(sends).toBe(1);
			expect(consumer.isDisposed()).toBe(true);
			await expect(consumer('key', 60)).rejects.toThrow('Throttle consumer is disposed.');
		}

		// Disposal before the count is handed back always cancels; only later disposal sees the count.
		const firstCount = outcomes.indexOf('count:1');

		expect(firstCount).toBeGreaterThan(0);
		expect(outcomes.slice(0, firstCount)).toEqual(
			Array(firstCount).fill('Error: Throttle consumer is disposed.'),
		);
		expect(outcomes.slice(firstCount)).toEqual(Array(outcomes.length - firstCount).fill('count:1'));
	});

	for (const [name, factory] of [
		['API', createThrottleMiddleware],
		['SCIM', createScimThrottleMiddleware],
	] as const) {
		test(`${name} middleware never admits a request disposed at any await boundary`, async () => {
			const statuses: number[] = [];

			for (let depth = 0; depth <= MAX_DEPTH; depth++) {
				let admitted = false;

				let disposed = false;

				const throttle = factory({
					redisUrl: 'unused',
					maxAttempts: 5,
					decaySeconds: 60,
					commandTimeoutMs: 60_000,
					redisClient: {
						send: async () => {
							afterMicrotasks(depth, () => {
								throttle.dispose();
								disposed = true;
							});

							return 1;
						},
					},
				});

				const response = await throttle(
					new Request('http://example.test/api/projects', {
						headers: { authorization: 'Bearer late-disposal-token' },
					}),
					async () => {
						expect(disposed).toBe(false);
						admitted = true;

						return new Response('admitted');
					},
				);

				statuses.push(response.status);

				if (admitted) {
					expect(response.status).toBe(200);
					continue;
				}

				expect(response.status).toBe(503);
				expect(response.headers.get('retry-after')).toBe('1');
				expect(await response.json()).toEqual(
					name === 'SCIM'
						? {
								schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
								status: '503',
								detail: 'Service Unavailable',
							}
						: {
								code: 'service_unavailable',
								error: 'Rate limiting is temporarily unavailable.',
							},
				);
			}

			// The sweep must cross the admission boundary: early disposal refuses, late disposal does not revoke.
			const firstAdmitted = statuses.indexOf(200);

			expect(firstAdmitted).toBeGreaterThan(0);
			expect(statuses.slice(0, firstAdmitted).every((status) => status === 503)).toBe(true);
			expect(statuses.slice(firstAdmitted).every((status) => status === 200)).toBe(true);
		});
	}

	test('a store reservation is never handed back once disposal lands before it', async () => {
		const outcomes: string[] = [];

		for (let depth = 0; depth <= MAX_DEPTH; depth++) {
			const store = createRedisThrottleStore({
				redisUrl: 'unused',
				commandTimeoutMs: 60_000,
				redisClient: {
					// The reservation script answers with the window it was handed.
					send: async (_command, args) => {
						afterMicrotasks(depth, () => {
							store.dispose();
						});

						return args.at(-1);
					},
				},
			});

			const outcome = await defined(store.reserve)('key', {
				scope: 'api',
				maxAttempts: 5,
				decaySeconds: 60,
			});

			outcomes.push(typeof outcome === 'function' ? 'reserved' : outcome);
		}

		const firstReserved = outcomes.indexOf('reserved');

		expect(firstReserved).toBeGreaterThan(0);
		expect(outcomes.slice(0, firstReserved)).toEqual(Array(firstReserved).fill('unavailable'));
		expect(outcomes.slice(firstReserved)).toEqual(
			Array(outcomes.length - firstReserved).fill('reserved'),
		);
	});
});
