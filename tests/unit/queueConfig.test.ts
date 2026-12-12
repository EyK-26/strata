import { describe, expect, test } from 'bun:test';

import {
	readQueueVisibilityMs,
	resolveQueueConfig,
	resolveQueueRuntimeConfig,
	resolveRedisQueueTransport,
	snapshotQueueRetryPolicy,
	snapshotQueueRuntimeConfig,
} from '../../src/core/queue/queueConfig';

describe('queue configuration snapshots', () => {
	test('defaults and explicit environments produce independent immutable policies', () => {
		expect(resolveQueueConfig({})).toEqual({ driver: 'sync', maxAttempts: 3, backoffMs: 1000 });
		const input = { QUEUE_DRIVER: 'redis', QUEUE_MAX_ATTEMPTS: '5', QUEUE_BACKOFF_MS: '250' };

		const config = resolveQueueConfig(input);

		input.QUEUE_DRIVER = 'sync';
		input.QUEUE_MAX_ATTEMPTS = '1';
		input.QUEUE_BACKOFF_MS = '0';
		expect(config).toEqual({ driver: 'redis', maxAttempts: 5, backoffMs: 250 });
		expect(Object.isFrozen(config)).toBe(true);
		expect(resolveQueueConfig(input)).toEqual({ driver: 'sync', maxAttempts: 1, backoffMs: 0 });
	});
	test('rejects invalid drivers, fractional or unbounded retry settings before effects', () => {
		for (const driver of ['horizon', ' redis', 'REDIS']) {
			expect(() => resolveQueueConfig({ QUEUE_DRIVER: driver })).toThrow(
				`QUEUE_DRIVER=${JSON.stringify(driver)}: expected one of sync, async, redis`,
			);
		}

		// Blank is unset everywhere, so it takes the default instead of failing.
		expect(resolveQueueConfig({ QUEUE_DRIVER: '' }).driver).toBe('sync');

		for (const value of ['0', '-1', '1.5', 'nope', 'Infinity', '9007199254740992']) {
			expect(() => resolveQueueConfig({ QUEUE_MAX_ATTEMPTS: value })).toThrow();
		}

		for (const value of ['-1', '1.5', 'nope', 'Infinity', '2147483648']) {
			expect(() => resolveQueueConfig({ QUEUE_BACKOFF_MS: value })).toThrow();
		}

		// Programmatic policies get the same bounds as the environment.
		for (const maxAttempts of [0, 1.5, Number.NaN]) {
			expect(() => snapshotQueueRetryPolicy({ maxAttempts, backoffMs: 0 })).toThrow(
				'QUEUE_MAX_ATTEMPTS must be a positive safe integer.',
			);
		}

		for (const backoffMs of [-1, 1.5, 2147483648]) {
			expect(() => snapshotQueueRetryPolicy({ maxAttempts: 1, backoffMs })).toThrow(
				'QUEUE_BACKOFF_MS must be a non-negative integer within the timer range.',
			);
		}

		const input = { maxAttempts: 2, backoffMs: 10 };

		const snapshot = snapshotQueueRetryPolicy(input);

		input.maxAttempts = 99;
		input.backoffMs = 99;
		expect(snapshot).toEqual({ maxAttempts: 2, backoffMs: 10 });
		expect(Object.isFrozen(snapshot)).toBe(true);
	});
	test('runtime captures namespace, visibility and transport independently of later environment/config drift', () => {
		const environment = {
			APP_KEY_PREFIX: 'owner-a',
			QUEUE_REDIS_TRANSPORT: 'streams',
			QUEUE_VISIBILITY_MS: '300',
		};

		const captured = resolveQueueRuntimeConfig(environment);

		environment.APP_KEY_PREFIX = 'owner-b';
		environment.QUEUE_REDIS_TRANSPORT = 'lists';
		environment.QUEUE_VISIBILITY_MS = 'bad';
		expect(captured).toEqual({
			transport: 'streams',
			visibilityMs: 300,
			queueKeys: ['owner-a:queue:high', 'owner-a:queue:default', 'owner-a:queue:low'],
		});
		expect(Object.isFrozen(captured.queueKeys)).toBe(true);
		expect(() =>
			snapshotQueueRuntimeConfig({
				transport: 'invalid',
				visibilityMs: 300,
				queueKeys: ['high', 'default', 'low'],
			} as never),
		).toThrow('explicit transport');
		const keys = ['high', 'default', 'low'] as [string, string, string];

		const snapshot = snapshotQueueRuntimeConfig({
			transport: 'lists',
			visibilityMs: 300,
			queueKeys: keys,
		});

		keys[0] = 'changed';
		expect(snapshot.queueKeys[0]).toBe('high');
		expect(() =>
			snapshotQueueRuntimeConfig({
				transport: 'lists',
				visibilityMs: 300,
				queueKeys: ['same', 'same', 'low'],
			}),
		).toThrow();
	});
	test('transport and visibility adapters validate explicit sources', () => {
		expect(resolveRedisQueueTransport({})).toBe('lists');
		expect(readQueueVisibilityMs({})).toBe(60000);
		expect(resolveRedisQueueTransport({ QUEUE_REDIS_TRANSPORT: 'streams' })).toBe('streams');
		expect(() => resolveRedisQueueTransport({ QUEUE_REDIS_TRANSPORT: 'true' })).toThrow(
			'QUEUE_REDIS_TRANSPORT',
		);
		for (const value of ['0', '-1', '29', '31.5', 'oops', 'Infinity', '2147483648']) {
			expect(() => readQueueVisibilityMs({ QUEUE_VISIBILITY_MS: value })).toThrow(
				'QUEUE_VISIBILITY_MS',
			);
		}

		expect(readQueueVisibilityMs({ QUEUE_VISIBILITY_MS: '200' })).toBe(200);
	});
});
