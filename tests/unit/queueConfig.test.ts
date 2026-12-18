import { describe, expect, test } from 'bun:test';

import {
	MAX_QUEUE_CONCURRENCY,
	readQueueConcurrency,
	readQueueVisibilityMs,
	resolveQueueConfig,
	resolveQueueRuntimeConfig,
	snapshotQueueConcurrency,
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
		for (const driver of ['horizon', 'async', ' redis', 'REDIS']) {
			expect(() => resolveQueueConfig({ QUEUE_DRIVER: driver })).toThrow(
				`QUEUE_DRIVER=${JSON.stringify(driver)}: expected one of sync, redis`,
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
	test('runtime snapshots the namespace and visibility before environment changes', () => {
		const environment = {
			APP_KEY_PREFIX: 'owner-a',
			QUEUE_VISIBILITY_MS: '300',
			QUEUE_CONCURRENCY: '4',
			QUEUE_COMMAND_TIMEOUT_MS: '750',
		};

		const captured = resolveQueueRuntimeConfig(environment);

		environment.APP_KEY_PREFIX = 'owner-b';
		environment.QUEUE_VISIBILITY_MS = 'bad';
		environment.QUEUE_CONCURRENCY = 'bad';
		environment.QUEUE_COMMAND_TIMEOUT_MS = 'bad';
		expect(captured).toEqual({
			concurrency: 4,
			visibilityMs: 300,
			queueKeys: ['owner-a:queue:high', 'owner-a:queue:default', 'owner-a:queue:low'],
			commandTimeoutMs: 750,
		});
		expect(resolveQueueRuntimeConfig({}).commandTimeoutMs).toBe(5000);
		for (const invalid of ['0', '-1', '1.5', '2147483648', 'soon']) {
			expect(() => resolveQueueRuntimeConfig({ QUEUE_COMMAND_TIMEOUT_MS: invalid })).toThrow(
				'QUEUE_COMMAND_TIMEOUT_MS',
			);
		}

		expect(() =>
			snapshotQueueRuntimeConfig({
				visibilityMs: 300,
				queueKeys: ['high', 'default', 'low'],
				commandTimeoutMs: '300',
			} as never),
		).toThrow('numeric command timeout');
		expect(Object.isFrozen(captured.queueKeys)).toBe(true);
		expect(() =>
			snapshotQueueRuntimeConfig({
				visibilityMs: '300',
				queueKeys: ['high', 'default', 'low'],
			} as never),
		).toThrow('numeric visibility');
		const keys = ['high', 'default', 'low'] as [string, string, string];

		const snapshot = snapshotQueueRuntimeConfig({
			visibilityMs: 300,
			queueKeys: keys,
		});

		keys[0] = 'changed';
		expect(snapshot.queueKeys[0]).toBe('high');
		expect(snapshot.concurrency).toBe(1);
		expect(() =>
			snapshotQueueRuntimeConfig({
				visibilityMs: 300,
				queueKeys: ['same', 'same', 'low'],
			}),
		).toThrow();
	});
	test('concurrency defaults to one and rejects invalid environment and programmatic bounds', () => {
		expect(readQueueConcurrency({})).toBe(1);
		expect(readQueueConcurrency({ QUEUE_CONCURRENCY: '8' })).toBe(8);
		expect(readQueueConcurrency({ QUEUE_CONCURRENCY: String(MAX_QUEUE_CONCURRENCY) })).toBe(256);
		for (const value of ['0', '-1', '1.5', 'oops', 'Infinity', '257']) {
			expect(() => readQueueConcurrency({ QUEUE_CONCURRENCY: value })).toThrow('QUEUE_CONCURRENCY');
		}

		for (const concurrency of [0, -1, 1.5, Number.NaN, Infinity, 257, '2', null]) {
			expect(() => snapshotQueueConcurrency(concurrency as never)).toThrow('concurrency');
			expect(() =>
				snapshotQueueRuntimeConfig({
					visibilityMs: 300,
					queueKeys: ['high', 'default', 'low'],
					concurrency: concurrency as never,
				}),
			).toThrow('concurrency');
		}

		const input = { visibilityMs: 300, queueKeys: ['h', 'd', 'l'], concurrency: 3 };

		const captured = snapshotQueueRuntimeConfig({
			...input,
			queueKeys: ['h', 'd', 'l'],
		});

		input.concurrency = 9;
		expect(captured.concurrency).toBe(3);
		expect(Object.isFrozen(captured)).toBe(true);
	});
	test('visibility settings validate explicit sources', () => {
		expect(readQueueVisibilityMs({})).toBe(60000);
		for (const value of ['0', '-1', '29', '31.5', 'oops', 'Infinity', '2147483648']) {
			expect(() => readQueueVisibilityMs({ QUEUE_VISIBILITY_MS: value })).toThrow(
				'QUEUE_VISIBILITY_MS',
			);
		}

		expect(readQueueVisibilityMs({ QUEUE_VISIBILITY_MS: '200' })).toBe(200);
	});
});
