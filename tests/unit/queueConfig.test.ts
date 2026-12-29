import { describe, expect, test } from 'bun:test';

import { resolveQueueConfig, resolveQueueRuntimeConfig } from '../../src/core/queue/queueConfig';

const resolve = (environment: Record<string, string>) => ({
	...resolveQueueConfig(environment),
	...resolveQueueRuntimeConfig(environment),
});

const keys = (prefix: string) =>
	['high', 'default', 'low'].map((priority) => `${prefix}:queue:${priority}`);

/** Every limit of every variable: the values on it, and those that are refused. */
const settings = [
	{
		name: 'QUEUE_DRIVER',
		accepted: { sync: 'sync', redis: 'redis' },
		refused: ['horizon', 'async', ' redis', 'REDIS'],
		expected: 'one of sync, redis',
		setting: 'driver',
	},
	{
		name: 'QUEUE_MAX_ATTEMPTS',
		accepted: { '1': 1, '9007199254740991': 9007199254740991 },
		refused: ['0', '-1', '1.5', 'NaN', 'Infinity', '9007199254740992'],
		expected: 'an integer >= 1',
		setting: 'maxAttempts',
	},
	{
		name: 'QUEUE_BACKOFF_MS',
		accepted: { '0': 0, '2147483647': 2147483647 },
		refused: ['-1', '1.5', 'NaN', 'Infinity', '2147483648'],
		expected: 'an integer between 0 and 2147483647',
		setting: 'backoffMs',
	},
	{
		name: 'QUEUE_CONCURRENCY',
		accepted: { '1': 1, '256': 256 },
		refused: ['0', '-1', '1.5', 'NaN', 'Infinity', '257', 'null'],
		expected: 'an integer between 1 and 256',
		setting: 'concurrency',
	},
	{
		name: 'QUEUE_VISIBILITY_MS',
		accepted: { '30': 30, '2147483647': 2147483647 },
		refused: ['0', '-1', '29', '31.5', 'NaN', 'Infinity', '2147483648'],
		expected: 'an integer between 30 and 2147483647',
		setting: 'visibilityMs',
	},
	{
		name: 'QUEUE_COMMAND_TIMEOUT_MS',
		accepted: { '1': 1, '2147483647': 2147483647 },
		refused: ['0', '-1', '1.5', 'NaN', 'Infinity', '2147483648', 'soon'],
		expected: 'an integer between 1 and 2147483647',
		setting: 'commandTimeoutMs',
	},
] as const;

describe('queue settings', () => {
	test('an empty environment, and a blank value, give the defaults', () => {
		const defaults = {
			driver: 'sync',
			maxAttempts: 3,
			backoffMs: 1000,
			concurrency: 1,
			visibilityMs: 60000,
			commandTimeoutMs: 5000,
			queueKeys: keys('strata'),
		};

		expect(resolve({})).toEqual(defaults as never);
		expect(resolve(Object.fromEntries(settings.map(({ name }) => [name, ''])))).toEqual(
			defaults as never,
		);
	});

	test.each(settings)('$name is read within its limits and refused outside them', (rule) => {
		const { name, accepted, refused, expected, setting } = rule;

		for (const [value, read] of Object.entries(accepted)) {
			expect(resolve({ [name]: value })[setting], value).toBe(read);
		}

		for (const value of refused) {
			expect(() => resolve({ [name]: value }), value).toThrow(
				`${name}=${JSON.stringify(value)}: expected ${expected}`,
			);
		}
	});

	test('the settings and the keys of the prefix keep what they were read from', () => {
		const environment = {
			APP_KEY_PREFIX: 'owner-a',
			QUEUE_DRIVER: 'redis',
			QUEUE_MAX_ATTEMPTS: '5',
			QUEUE_CONCURRENCY: '4',
		};

		const policy = resolveQueueConfig(environment);

		const runtime = resolveQueueRuntimeConfig(environment);

		environment.APP_KEY_PREFIX = 'owner-b';
		environment.QUEUE_MAX_ATTEMPTS = '1';
		environment.QUEUE_CONCURRENCY = 'bad';

		expect(policy).toEqual({ driver: 'redis', maxAttempts: 5, backoffMs: 1000 });
		expect(runtime.concurrency).toBe(4);
		expect([...runtime.queueKeys]).toEqual(keys('owner-a'));

		for (const settled of [policy, runtime, runtime.queueKeys]) {
			expect(Object.isFrozen(settled)).toBe(true);
		}
	});
});
