import { describe, expect, test } from 'bun:test';

import { ServiceContainer } from '#core/contracts/container';
import {
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	CORE_HTTP_THROTTLES_TOKEN,
	type SharedThrottleStore,
} from '#core/contracts/serviceTokens';
import {
	createRedisThrottleConsumer,
	createRedisThrottleStore,
} from '#core/http/redisThrottleStore';

import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { createHttpThrottles, type HttpThrottles } from '../../src/bootstrap/httpThrottles';
import { defined } from '../helpers/defined';
import { runtimeSettings } from '../helpers/runtimeSettings';
import { scimOverRedis } from '../helpers/scimThrottle';
import { sharedThrottles } from '../helpers/sharedThrottles';

/** Runs `action` after `depth` chained microtask hops, so disposal can land between any two awaits. */
function afterMicrotasks(depth: number, action: () => void): void {
	if (depth === 0) {
		action();

		return;
	}

	queueMicrotask(() => afterMicrotasks(depth - 1, action));
}

const MAX_DEPTH = 12;

function kernelThrottles(shared: SharedThrottleStore): HttpThrottles {
	const container = new ServiceContainer();

	container.set(APPLICATION_SETTINGS, runtimeSettings());
	container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, shared);
	container.set(CORE_HTTP_THROTTLES_TOKEN, { uploads: { maxAttempts: 5, decaySeconds: 60 } });

	return createHttpThrottles(container, {
		cors: undefined,
		securityHeaders: { production: false, frontendMode: 'api' },
		maxBodyBytes: 1024,
		rateLimitPerMinute: 5,
		memoryThrottle: {},
		namespace: 'late-disposal',
		loginRateLimit: { maxAttempts: 5, decaySeconds: 60 },
		registerRateLimit: { maxAttempts: 5, decaySeconds: 60 },
	});
}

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

	test('SCIM middleware never admits a request disposed at any await boundary', async () => {
		const statuses: number[] = [];

		for (let depth = 0; depth <= MAX_DEPTH; depth++) {
			let admitted = false;

			let disposed = false;

			const throttle = scimOverRedis({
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
				new Request('http://example.test/scim/v2/Users', {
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
			expect(await response.json()).toEqual({
				schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
				status: '503',
				detail: 'Service Unavailable',
			});
		}

		// The sweep must cross the admission boundary: early disposal refuses, late disposal does not revoke.
		const firstAdmitted = statuses.indexOf(200);

		expect(firstAdmitted).toBeGreaterThan(0);
		expect(statuses.slice(0, firstAdmitted).every((status) => status === 503)).toBe(true);
		expect(statuses.slice(firstAdmitted).every((status) => status === 200)).toBe(true);
	});

	for (const [name, limit] of [
		['API', (throttles: HttpThrottles) => defined(throttles.api())],
		['registration', (throttles: HttpThrottles) => throttles.register()],
		['named', (throttles: HttpThrottles) => throttles.named('uploads')],
	] as const) {
		test(`the ${name} limit never admits a request when the application stops at any await boundary`, async () => {
			const statuses: (number | undefined)[] = [];

			for (let depth = 0; depth <= MAX_DEPTH; depth++) {
				const store = createRedisThrottleStore({
					redisUrl: 'unused',
					commandTimeoutMs: 60_000,
					redisClient: {
						send: async () => {
							afterMicrotasks(depth, () => {
								shared.close();
							});

							return 1;
						},
					},
				});

				const shared = sharedThrottles(store);

				const throttles = kernelThrottles(shared);

				statuses.push((await limit(throttles)(new Request('http://example.test/a')))?.status);
				store.dispose();
			}

			// Admitted, without a response, only when disposal lands after the decision is handed back.
			const firstAdmitted = statuses.indexOf(undefined);

			expect(firstAdmitted).toBeGreaterThan(0);
			expect(statuses.slice(0, firstAdmitted)).toEqual(Array(firstAdmitted).fill(503));
			expect(statuses.slice(firstAdmitted)).toEqual(
				Array(statuses.length - firstAdmitted).fill(undefined),
			);
		});
	}

	test('a store attempt is never allowed once disposal lands before the decision', async () => {
		const outcomes: string[] = [];

		for (let depth = 0; depth <= MAX_DEPTH; depth++) {
			const store = createRedisThrottleStore({
				redisUrl: 'unused',
				commandTimeoutMs: 60_000,
				redisClient: {
					send: async () => {
						afterMicrotasks(depth, () => {
							store.dispose();
						});

						return 1;
					},
				},
			});

			outcomes.push(await store.attempt('key', { scope: 'api', maxAttempts: 5, decaySeconds: 60 }));
		}

		const firstAllowed = outcomes.indexOf('allowed');

		expect(firstAllowed).toBeGreaterThan(0);
		expect(outcomes.slice(0, firstAllowed)).toEqual(Array(firstAllowed).fill('unavailable'));
		expect(outcomes.slice(firstAllowed)).toEqual(
			Array(outcomes.length - firstAllowed).fill('allowed'),
		);
	});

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
