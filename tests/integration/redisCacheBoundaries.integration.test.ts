import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { RedisClient } from 'bun';

import { CacheLoader } from '../../src/core/cache/cacheLoader';
import { CACHE_ENTRY_MAX_TAGS } from '../../src/core/cache/entryTags';
import RedisCacheStore, {
	normalizeRedisCacheOptions,
	type RedisCacheOptions,
	validateCacheNamespace,
} from '../../src/core/cache/redisCacheStore';
import { CacheRepository } from '../../src/core/cache/repository';
import { defined } from '../helpers/defined';
import { isScriptCommand } from '../helpers/redisScripts';

const redisUrl = process.env.REDIS_URL?.trim() || 'redis://127.0.0.1:6379';

const fast = {
	leaseMs: 30,
	fillTimeoutMs: 2000,
	waitTimeoutMs: 4000,
	generationRetentionMs: 5000,
	pollMs: 10,
} satisfies RedisCacheOptions;

// For an owner that must still hold its fill while another store waits: a loaded machine
// can miss the renewals of a 30ms lease, and the waiter would then claim the fill itself.
const held = {
	...fast,
	leaseMs: 10_000,
	fillTimeoutMs: 20_000,
	generationRetentionMs: 40_000,
} satisfies RedisCacheOptions;

const stores: RedisCacheStore[] = [];

const restores: Array<() => void> = [];

afterEach(async () => {
	for (const restore of restores.splice(0)) {
		restore();
	}

	const [first] = stores;

	if (first) {
		const cleaner = new RedisCacheStore(
			redisUrl,
			10_000,
			{ ...fast, maxConcurrentLoads: 10 },
			namespaceOf.get(first),
		);

		await cleaner.clear();
		cleaner.close();
	}

	for (const store of stores.splice(0)) {
		store.close();
	}
});

const namespaceOf = new WeakMap<RedisCacheStore, string>();

function sharedStores(
	count: number,
	options: RedisCacheOptions = fast,
	capacity = 10,
): RedisCacheStore[] {
	const namespace = `cache-boundaries-${crypto.randomUUID()}:cache:v6:`;

	return Array.from({ length: count }, () => {
		const store = new RedisCacheStore(
			redisUrl,
			10_000,
			{ ...options, maxConcurrentLoads: capacity },
			namespace,
		);

		namespaceOf.set(store, namespace);
		stores.push(store);

		return store;
	});
}

function gate() {
	let open!: () => void;

	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});

	return { open, opened };
}

/** Intercepts Redis cache script calls by operation; other calls reach Redis unchanged. */
function interceptOperation(
	op: string,
	handle: (forward: () => Promise<unknown>) => Promise<unknown>,
): readonly string[] {
	const releases: string[] = [];

	const original = RedisClient.prototype.send;

	const spy = spyOn(RedisClient.prototype, 'send').mockImplementation(function (
		this: RedisClient,
		command: string,
		args: string[],
	) {
		const forward = () => original.call(this, command, args);

		// The script's own arguments follow its keys; a written payload comes after them.
		const request = isScriptCommand(command) ? args[2 + Number(args[1])] : undefined;

		const operation = request ? (JSON.parse(request) as { op?: string; key?: string }) : undefined;

		if (operation?.op === 'release' && operation.key) {
			releases.push(operation.key);
		}

		if ((command === 'SCAN' && op === 'SCAN') || operation?.op === op) {
			return handle(forward) as ReturnType<RedisClient['send']>;
		}

		return forward();
	});

	restores.push(() => spy.mockRestore());

	return releases;
}

describe('Redis cache configuration validation', () => {
	test('rejects missing URLs, namespaces, capacities and option bounds before connecting', () => {
		expect(() => new RedisCacheStore('', 1000, { maxConcurrentLoads: 10 })).toThrow(
			'Redis cache requires an explicit URL.',
		);
		expect(() => validateCacheNamespace('')).toThrow('Cache namespace must be a nonempty string.');
		expect(() => new RedisCacheStore(redisUrl, 1000, { maxConcurrentLoads: 10 }, '')).toThrow(
			'Cache namespace must be a nonempty string.',
		);

		for (const maxConcurrentLoads of [0, -1, 1.5]) {
			expect(() => normalizeRedisCacheOptions(1000, { maxConcurrentLoads })).toThrow(
				'maxConcurrentLoads must be a positive safe integer.',
			);
		}

		expect(
			normalizeRedisCacheOptions(1000, { maxConcurrentLoads: 10_001 }).maxConcurrentLoads,
		).toBe(10_001);
		expect(() => normalizeRedisCacheOptions(1000, { pollMs: 0 })).toThrow(
			'pollMs must be a positive safe integer.',
		);
		expect(() => normalizeRedisCacheOptions(1000, { leaseMs: 20 })).toThrow(
			'Invalid Redis cache lease, deadline or generation bounds.',
		);
		expect(() => normalizeRedisCacheOptions(1000, { generationRetentionMs: 1 })).toThrow(
			'Invalid Redis cache lease, deadline or generation bounds.',
		);
	});
});

describe('Redis cache input bounds', () => {
	test('oversized identities, tag sets, query separators and unserializable values are rejected', async () => {
		const [store] = sharedStores(1);

		await expect(store?.get('k'.repeat(4097))).rejects.toThrow('Invalid Redis cache identity.');
		await expect(
			store?.set(
				'item',
				1,
				undefined,
				Array.from({ length: CACHE_ENTRY_MAX_TAGS + 1 }, (_, index) => `tag-${index}`),
			),
		).rejects.toThrow('Cache entries support at most 32 tags of 1024 bytes each.');
		await expect(store?.set('item', 1, undefined, ['t'.repeat(1025)])).rejects.toThrow(
			'Cache entries support at most 32 tags of 1024 bytes each.',
		);
		await expect(store?.get(`item${'?'.repeat(33)}`)).rejects.toThrow(
			'Redis cache identities support at most 32 query separators.',
		);
		await expect(store?.set('item', undefined)).rejects.toThrow(
			'Redis cache values must be JSON serializable.',
		);
		expect(await store?.get('item')).toBeUndefined();
	});
});

describe('Redis cache fill waiting', () => {
	test('a waiter gives up at its wait deadline while another process holds the fill', async () => {
		const [owner, waiter] = sharedStores(2, held);

		const limited = new RedisCacheStore(
			redisUrl,
			10_000,
			{ ...fast, waitTimeoutMs: 60, maxConcurrentLoads: 10 },
			namespaceOf.get(waiter as RedisCacheStore),
		);

		stores.push(limited);
		const started = gate();

		const release = gate();

		const filling = owner?.getOrSetTagged(
			'item',
			async () => {
				started.open();
				await release.opened;

				return 'owned';
			},
			[],
		);

		await started.opened;
		let loaderCalled = false;

		await expect(
			limited.getOrSetTagged(
				'item',
				async () => {
					loaderCalled = true;

					return 'local';
				},
				[],
			),
		).rejects.toThrow('Redis cache fill wait deadline exceeded.');
		expect(loaderCalled).toBe(false);
		release.open();
		expect(await filling).toBe('owned');
	});

	test('closing a waiting store ends its wait without loading', async () => {
		const [owner] = sharedStores(1, held);

		const waiter = new RedisCacheStore(
			redisUrl,
			10_000,
			{ ...fast, pollMs: 200, maxConcurrentLoads: 10 },
			namespaceOf.get(owner as RedisCacheStore),
		);

		stores.push(waiter);
		const started = gate();

		const release = gate();

		const filling = owner?.getOrSetTagged(
			'item',
			async () => {
				started.open();
				await release.opened;

				return 'owned';
			},
			[],
		);

		await started.opened;
		const claimed = gate();

		// The owner's claim is settled; only the waiter claims from here. Its continuation reaches
		// the poll timer in microtasks, so the next macrotask observes it waiting, however slowly
		// the claim itself (a cold connection) answered.
		interceptOperation('claim', async (forward) => {
			const result = await forward();

			setImmediate(claimed.open);

			return result;
		});
		const waiting = waiter
			.getOrSetTagged('item', async () => 'local', [])
			.catch((error: Error) => error);

		await claimed.opened;
		waiter.close();
		expect(((await waiting) as Error).message).toBe('Redis cache store is closed.');
		release.open();
		expect(await filling).toBe('owned');
	});

	test('local fill capacity releases a granted claim instead of loading', async () => {
		const [store, observer] = sharedStores(2, fast, 1);

		const started = gate();

		const granted = gate();

		const reclaimed = gate();

		const release = gate();

		const attempts: AbortSignal[] = [];

		// Hold the second key's real claim reply until the replacement loader owns
		// the local slot. A Redis round trip after that point can outlive a lease.
		let hold = true;

		const released = interceptOperation('claim', async (forward) => {
			const result = await forward();

			if (hold) {
				hold = false;
				granted.open();
				await reclaimed.opened;
			}

			return result;
		});

		let ran = false;

		const second = defined(store).getOrSetTagged(
			'second',
			async () => {
				ran = true;

				return 2;
			},
			[],
		);

		await Promise.race([granted.opened, second]);
		const first = defined(store).getOrSetTagged(
			'first',
			async (signal) => {
				attempts.push(defined(signal));

				if (attempts.length === 1) {
					started.open();
				} else {
					reclaimed.open();
				}

				await release.opened;

				return 1;
			},
			[],
		);

		try {
			await Promise.race([started.opened, first]);
			await defined(observer).invalidate('first');
			// A lost lease aborts the first attempt. Only the replacement loader owns
			// the local slot, and timers cannot tell us when that loader has started.
			await Promise.race([reclaimed.opened, first]);
			expect(attempts[0]?.aborted).toBe(true);
			expect(attempts[1]?.aborted).toBe(false);
			await expect(second).rejects.toThrow('Redis cache local fill capacity exceeded.');
			expect(ran).toBe(false);
			expect(released).toContain('second');
			expect(await defined(observer).getOrSetTagged('second', async () => 'other', [])).toBe(
				'other',
			);
		} finally {
			reclaimed.open();
			release.open();
			expect(await first).toBe(1);
		}
	});
});

describe('Redis cache lease renewal', () => {
	test('a renewal that finds the lease invalidated aborts the fill, which never publishes', async () => {
		const [owner, other] = sharedStores(2, fast);

		const started = gate();

		const release = gate();

		const signals: AbortSignal[] = [];

		const filling = owner?.getOrSetTagged(
			'item',
			async (signal) => {
				signals.push(defined(signal));
				started.open();
				await release.opened;

				return `run-${signals.length}`;
			},
			[],
		);

		await started.opened;
		await other?.invalidate('item');

		// The next renewal finds the lease gone: the first run is aborted and the call claims again.
		while (signals.length < 2) {
			await Bun.sleep(1);
		}

		expect(signals[0]?.aborted).toBe(true);
		expect(signals[0]?.reason).toEqual(new Error('Redis cache fill lease lost.'));
		release.open();
		expect(await filling).toBe('run-2');
		expect(await other?.get('item')).toBe('run-2');
	});

	test('a fill that loses its lease after the wait deadline rejects instead of claiming again', async () => {
		const [owner, other] = sharedStores(2, fast);

		const started = gate();

		const now = performance.now.bind(performance);

		let skew = 0;

		const clock = spyOn(performance, 'now').mockImplementation(() => now() + skew);

		restores.push(() => clock.mockRestore());
		let loads = 0;

		const filling = owner?.getOrSetTagged(
			'item',
			async (signal) => {
				loads++;
				started.open();
				await new Promise<void>((resolve) => {
					// The wait deadline passes as the lease is lost.
					defined(signal).addEventListener(
						'abort',
						() => {
							skew = fast.waitTimeoutMs;
							resolve();
						},
						{ once: true },
					);
				});

				return 'stale';
			},
			[],
		);

		await started.opened;
		await other?.invalidate('item');
		await expect(filling).rejects.toThrow('Redis cache fill wait deadline exceeded.');
		expect(loads).toBe(1);
	});

	test('a renewal slower than the interval is never overlapped by the next', async () => {
		// Each renewal takes longer than the 40ms interval but well under half the lease.
		const [owner] = sharedStores(1, { ...fast, leaseMs: 120 });

		let renewals = 0;

		let running = 0;

		let overlapping = 0;

		interceptOperation('renew', async (forward) => {
			renewals += 1;
			running += 1;
			overlapping = Math.max(overlapping, running);
			await Bun.sleep(45);

			try {
				return await forward();
			} finally {
				running -= 1;
			}
		});

		const result = await owner?.getOrSetTagged(
			'item',
			async () => {
				await Bun.sleep(200);

				return 'value';
			},
			[],
		);

		expect(result).toBe('value');
		expect(renewals).toBeGreaterThan(1);
		expect(overlapping).toBe(1);
	});

	test('a failing renewal aborts the loader with the Redis error', async () => {
		const [owner] = sharedStores(1, fast);

		const failure = new Error('renewal transport failure');

		interceptOperation('renew', async () => {
			throw failure;
		});

		let signal: AbortSignal | undefined;

		await expect(
			owner?.getOrSetTagged(
				'item',
				async (value) => {
					signal = value;

					return new Promise<never>(() => {});
				},
				[],
			),
		).rejects.toBe(failure);
		expect(signal?.reason).toBe(failure);
	});
});

describe('Redis cache retirement', () => {
	test('a reply that arrives after the store closed is discarded', async () => {
		const [store] = sharedStores(1, fast);

		await store?.set('item', 'value');
		interceptOperation('get', async (forward) => {
			const reply = await forward();

			store?.close();

			return reply;
		});

		// The store's closure error, not the reply: closing refuses every reply not yet handed back.
		await expect(store?.get('item')).rejects.toThrow('Redis cache store is closed.');
	});
});

describe('Redis cache payloads', () => {
	test('an entry whose payload is gone is a miss that the next remember fills', async () => {
		const [store] = sharedStores(1, fast);

		const redis = new RedisClient(redisUrl);

		try {
			await store?.set('item', 'stored');
			const namespace = namespaceOf.get(store as RedisCacheStore);

			const [entry = ''] = await redis.keys(`${namespace}*:e:*`);

			expect(await redis.send('HDEL', [entry, 'payload'])).toBe(1);
			expect(await store?.get('item')).toBeUndefined();
			expect(await store?.getOrSetTagged('item', async () => 'filled', [])).toBe('filled');
			expect(await store?.get('item')).toBe('filled');
		} finally {
			redis.close();
		}
	});

	/**
	 * Holds back the next payload read, after the script has been asked, until `between` ran.
	 * Call the result again to arm it for a later read.
	 */
	function interleave(): (between: () => Promise<unknown>) => void {
		const original = RedisClient.prototype.send;

		let next: (() => Promise<unknown>) | undefined;

		const spy = spyOn(RedisClient.prototype, 'send').mockImplementation(function (
			this: RedisClient,
			command: string,
			args: string[],
		) {
			const between = command === 'HMGET' ? next : undefined;

			if (!between) {
				return original.call(this, command, args);
			}

			next = undefined;

			return between().then(() => original.call(this, command, args));
		});

		restores.push(() => spy.mockRestore());

		return (between) => {
			next = between;
		};
	}

	test('a payload replaced between the two reads is never taken for the checked entry', async () => {
		const [reader, writer] = sharedStores(2, fast);

		const beforeNextPayloadRead = interleave();

		await reader?.set('item', 'old', undefined, ['a']);
		beforeNextPayloadRead(async () => writer?.set('item', 'other', undefined, ['b']));
		expect(await reader?.get('item')).toBeUndefined();
		expect(await reader?.get('item')).toBe('other');

		// remember asks again and takes the value that replaced the one it checked.
		beforeNextPayloadRead(async () => writer?.set('item', 'newest'));
		let loads = 0;

		expect(await reader?.getOrSetTagged('item', async () => String(++loads), [])).toBe('newest');
		expect(loads).toBe(0);
	});

	test('an entry removed between the two reads is a miss', async () => {
		const [reader, writer] = sharedStores(2, fast);

		const beforeNextPayloadRead = interleave();

		await reader?.set('item', 'old');
		beforeNextPayloadRead(async () => writer?.invalidate('item'));
		expect(await reader?.get('item')).toBeUndefined();
	});

	test('callers waiting for a fill do not fetch the entry it replaces on each poll', async () => {
		const [filling, waiting] = sharedStores(2, held);

		await filling?.set('item', 'without the tag', undefined, ['one']);
		const loading = Promise.withResolvers<void>();

		const loaded = Promise.withResolvers<string>();

		const fill = filling?.getOrSetTagged(
			'item',
			() => {
				loading.resolve();

				return loaded.promise;
			},
			['two'],
		);

		await loading.promise;
		const original = RedisClient.prototype.send;

		let polls = 0;

		let payloadReads = 0;

		const spy = spyOn(RedisClient.prototype, 'send').mockImplementation(function (
			this: RedisClient,
			command: string,
			args: string[],
		) {
			if (command === 'HMGET') {
				payloadReads++;
			} else if (args.some((arg) => arg.startsWith('{"op":"claim"')) && ++polls === 4) {
				loaded.resolve('with the tag');
			}

			return original.call(this, command, args);
		});

		restores.push(() => spy.mockRestore());
		expect(await waiting?.getOrSetTagged('item', async () => 'not run', ['two'])).toBe(
			'with the tag',
		);
		expect(await fill).toBe('with the tag');
		expect(polls).toBeGreaterThanOrEqual(5);
		// One with the first claim, one for the value that was filled.
		expect(payloadReads).toBe(2);
	});

	test('a caller that may take a stale value takes the one it waited for', async () => {
		const [filling, waiting] = sharedStores(2, held).map((store) => new CacheRepository(store));

		const loading = Promise.withResolvers<void>();

		const loaded = Promise.withResolvers<string>();

		// Every value is stale as soon as it is written.
		const window = [0, 60_000] as const;

		const fill = filling?.flexible('item', window, () => {
			loading.resolve();

			return loaded.promise;
		});

		await loading.promise;
		const original = RedisClient.prototype.send;

		let polls = 0;

		const spy = spyOn(RedisClient.prototype, 'send').mockImplementation(function (
			this: RedisClient,
			command: string,
			args: string[],
		) {
			if (args.some((arg) => arg.startsWith('{"op":"claim"')) && ++polls === 3) {
				loaded.resolve('first');
			}

			return original.call(this, command, args);
		});

		restores.push(() => spy.mockRestore());

		const waited = await waiting?.flexible('item', window, async (): Promise<string> => {
			throw new Error('The second load failed.');
		});

		expect(waited?.value).toBe('first');
		await expect(waited?.refresh).rejects.toThrow('The second load failed.');
		expect((await fill)?.value).toBe('first');
		expect(polls).toBeGreaterThanOrEqual(3);
	});

	test('an off-contract payload reply fails the operation', async () => {
		const [store] = sharedStores(1, fast);

		const replies: unknown[] = [null, ['only'], [1, 'payload']];

		const original = RedisClient.prototype.send;

		const spy = spyOn(RedisClient.prototype, 'send').mockImplementation(function (
			this: RedisClient,
			command: string,
			args: string[],
		) {
			return command === 'HMGET'
				? (Promise.resolve(replies.shift()) as ReturnType<RedisClient['send']>)
				: original.call(this, command, args);
		});

		restores.push(() => spy.mockRestore());

		for (let attempt = 0; attempt < 3; attempt++) {
			await expect(store?.get('item')).rejects.toThrow('Invalid Redis cache entry.');
		}

		expect(replies).toHaveLength(0);
	});
});

describe('Redis cache script replies', () => {
	test('off-contract script replies fail the operation instead of being trusted', async () => {
		const [store] = sharedStores(1, fast);

		const replies = ['null', '[]', '{"token":3}', '{"kind":"stale"}', '{"kind":"value"}'];

		interceptOperation('get', async () => replies.shift());

		for (let attempt = 0; attempt < 5; attempt++) {
			await expect(store?.get('item')).rejects.toThrow('Invalid Redis cache script result.');
		}

		expect(replies).toHaveLength(0);
	});
});

test('invalid cache settings and tags are rejected', async () => {
	const misplaced = { ...fast, maxEntries: 7 };

	expect(() => normalizeRedisCacheOptions(1000, misplaced)).toThrow(
		'Unknown Redis cache option: maxEntries',
	);
	const [store] = sharedStores(1);

	await expect(store?.flushTags(['é'.repeat(513)])).rejects.toThrow('1024 bytes');
});

test('retired caches reject new claims and bypass loads', async () => {
	const [store] = sharedStores(1);

	const loads = new CacheLoader(1, 200);

	let attempts = 0;

	const loader = async () => ++attempts;

	loads.close();
	store?.close();
	await expect(store?.getOrSetTagged('retired', loader, [])).rejects.toThrow('closed');
	await expect(loads.runLoader(loader)).rejects.toThrow('closed');
	expect(attempts).toBe(0);
});
