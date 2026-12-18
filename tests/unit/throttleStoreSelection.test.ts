import { describe, expect, test } from 'bun:test';

import { createMemoryThrottleStore } from '@getstrata/core/http/memoryThrottleMiddleware';
import {
	type RedisThrottleClient,
	selectThrottleStore,
} from '@getstrata/core/http/redisThrottleStore';
import { createScimThrottleMiddleware } from '@getstrata/core/http/scimThrottleMiddleware';
import {
	createThrottleMiddleware,
	type ThrottleAttempt,
	type ThrottleStore,
} from '@getstrata/core/http/throttleMiddleware';

function recordingStore(): ThrottleStore & { attempts: number; disposed: number } {
	return {
		attempts: 0,
		disposed: 0,
		async attempt(_key: string, _attempt: ThrottleAttempt) {
			this.attempts++;

			return 'allowed' as const;
		},
		dispose() {
			this.disposed++;
		},
	};
}

function recordingRedis() {
	const commands: string[] = [];

	return {
		commands,
		client: {
			send: async (command: string) => {
				commands.push(command);

				return 1;
			},
		},
	};
}

const policy = { maxAttempts: 5, decaySeconds: 60 } as const;

const request = () => new Request('http://example.test/api/items');

const next = async () => new Response('admitted');

describe('selectThrottleStore', () => {
	test('a shared store wins over Redis and stays owned by the caller', () => {
		const shared = recordingStore();

		const selected = selectThrottleStore({ store: shared, redisUrl: 'redis://unused' }, () => {
			throw new Error('The fallback must not be built when a store is shared.');
		});

		expect(selected).toEqual({ store: shared, owned: false });
	});

	test('a Redis URL or client selects an owned Redis store', async () => {
		const redis = recordingRedis();

		const selected = selectThrottleStore({ redisUrl: ' ', redisClient: redis.client }, () => {
			throw new Error('The fallback must not be built when Redis is configured.');
		});

		expect(selected.owned).toBe(true);
		expect(
			await selected.store.attempt('key', { scope: 's', maxAttempts: 1, decaySeconds: 60 }),
		).toBe('allowed');
		expect(redis.commands).toEqual(['EVAL']);
		selected.store.dispose();
	});

	test('a blank URL without a client uses the fallback, and with no fallback refuses at once', () => {
		const memory = createMemoryThrottleStore();

		expect(selectThrottleStore({ redisUrl: '  ' }, () => memory)).toEqual({
			store: memory,
			owned: true,
		});
		expect(() => selectThrottleStore({ redisUrl: '  ' })).toThrow(
			'A throttle needs a shared store, a Redis URL or a Redis client.',
		);
		expect(() => selectThrottleStore({})).toThrow('needs a shared store');
		memory.dispose();
	});
});

type SelectionOptions = {
	readonly maxAttempts: number;
	readonly decaySeconds: number;
	readonly redisUrl: string;
	readonly store?: ThrottleStore;
	readonly redisClient?: RedisThrottleClient;
};

// Every throttle that chooses its own store goes through the same rule (CLAUDE.md rule 9).
const callers = [
	{
		name: 'API throttle',
		create: (options: SelectionOptions) => createThrottleMiddleware(options),
		fallback: 'refuses' as const,
	},
	{
		name: 'SCIM throttle',
		create: (options: SelectionOptions) => createScimThrottleMiddleware(options),
		fallback: 'memory' as const,
	},
];

for (const caller of callers) {
	describe(`${caller.name} store selection`, () => {
		test('counts in a shared store and never disposes it', async () => {
			const shared = recordingStore();

			const throttle = caller.create({ ...policy, store: shared, redisUrl: 'redis://unused' });

			expect((await throttle(request(), next)).status).toBe(200);
			expect(shared.attempts).toBe(1);
			throttle.dispose();
			expect(shared.disposed).toBe(0);
		});

		test('counts in Redis when a client is configured', async () => {
			const redis = recordingRedis();

			const throttle = caller.create({ ...policy, redisClient: redis.client, redisUrl: '' });

			expect((await throttle(request(), next)).status).toBe(200);
			expect(redis.commands).toEqual(['EVAL']);
			throttle.dispose();
		});

		test('without a store or Redis it follows its fallback', async () => {
			if (caller.fallback === 'refuses') {
				expect(() => caller.create({ ...policy, redisUrl: ' ' })).toThrow('needs a shared store');

				return;
			}

			const throttle = createScimThrottleMiddleware({ ...policy, redisUrl: ' ' });

			expect((await throttle(request(), next)).status).toBe(200);
			expect(throttle.stats()?.retainedBuckets).toBe(1);
			throttle.dispose();
		});
	});
}
