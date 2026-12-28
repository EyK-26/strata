import { describe, expect, jest, test } from 'bun:test';

import { RedisClient } from 'bun';

import RedisCacheStore, { type RedisCacheOptions } from '../../src/core/cache/redisCacheStore';
import { CacheRepository } from '../../src/core/cache/repository';

const redisUrl = process.env.REDIS_URL?.trim() ?? '';

const describeRedis = redisUrl ? describe : describe.skip;

const options = {
	leaseMs: 400,
	fillTimeoutMs: 4000,
	waitTimeoutMs: 6000,
	generationRetentionMs: 5000,
	pollMs: 20,
} satisfies RedisCacheOptions;

function fixture(
	ttlMs: number | null = 10_000,
	capacity = 10,
	coordination: RedisCacheOptions = options,
) {
	const prefix = `cache-coordination-${crypto.randomUUID()}`;

	const namespace = `${prefix}:cache:v7:`;

	const stores: [RedisCacheStore, RedisCacheStore, RedisCacheStore] = [
		new RedisCacheStore(
			redisUrl,
			ttlMs,
			{ ...coordination, maxConcurrentLoads: capacity },
			namespace,
		),
		new RedisCacheStore(
			redisUrl,
			ttlMs,
			{ ...coordination, maxConcurrentLoads: capacity },
			namespace,
		),
		new RedisCacheStore(
			redisUrl,
			ttlMs,
			{ ...coordination, maxConcurrentLoads: capacity },
			namespace,
		),
	];

	const slot = new Bun.CryptoHasher('sha256').update(namespace).digest('hex');

	const base = `${namespace}{${slot}}:`;

	const hash = (value: string) => new Bun.CryptoHasher('sha256').update(value).digest('hex');

	const keys = {
		generation: `${base}generation`,
		lease: (key: string) => `${base}l:${hash(key)}`,
		entry: (key: string) => `${base}e:${hash(key)}`,
		tag: (tag: string) => `${base}g:tag:${hash(tag)}`,
		prefix: (prefix: string) => `${base}g:prefix:${hash(prefix)}`,
	};

	const control = `${prefix}:control`;

	const client = new RedisClient(redisUrl);

	const children: ReturnType<typeof spawn>[] = [];

	return {
		prefix,
		namespace,
		stores,
		keys,
		client,
		control,
		children,
		async close() {
			for (const child of children) {
				if (child.exitCode === null && child.signalCode === null) {
					try {
						process.kill(child.pid, 'SIGCONT');
						process.kill(child.pid, 'SIGKILL');
					} catch (error) {
						if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
							throw error;
						}
					}
				}

				await child.exited;
			}

			try {
				await stores[0].clear();
				await client.del(
					...[
						control,
						`${control}:ready`,
						`${control}:start`,
						`${control}:started`,
						`${control}:owner`,
						`${control}:release`,
					],
				);
			} finally {
				for (const store of stores) {
					store.close();
				}

				client.close();
			}
		},
	};
}

function spawn(
	prefix: string,
	control: string,
	value: string,
	delay = 0,
	blocked = false,
	coordination: RedisCacheOptions = options,
	/** Label each loader run (`value-1`, `value-2`) so a refill is told from the first fill. */
	labelRuns = false,
) {
	const script = `
import { RedisClient } from 'bun';
import RedisCacheStore from ${JSON.stringify(new URL('../../src/core/cache/redisCacheStore.ts', import.meta.url).href)};
const redis = new RedisClient(process.env.REDIS_URL);
const control = process.env.CACHE_CONTROL;
const store = new RedisCacheStore(
	process.env.REDIS_URL,
	10000,
	{ ...JSON.parse(process.env.CACHE_OPTIONS), maxConcurrentLoads: 10 },
	process.env.CACHE_NAMESPACE,
);
let runs = 0;
try {
  await redis.incr(control + ':ready');
  while (!(await redis.get(control + ':start'))) await Bun.sleep(10);
  const value = await store.getOrSetTagged('catalog?user=1', async () => {
    runs++;
    await redis.incr(control + ':started');
    await redis.set(control + ':owner', String(process.pid));
    if (process.env.CACHE_BLOCKED === 'true') while (!(await redis.get(control + ':release'))) await Bun.sleep(10);
    await Bun.sleep(Number(process.env.CACHE_DELAY));
    return process.env.CACHE_LABEL_RUNS === 'true' ? process.env.CACHE_VALUE + '-' + runs : process.env.CACHE_VALUE;
  }, ['catalog']);
  console.log(JSON.stringify(value));
} finally { store.close(); redis.close(); }
`;

	return Bun.spawn([process.execPath, '-e', script], {
		env: {
			...process.env,
			CACHE_NAMESPACE: `${prefix}:cache:v7:`,
			CACHE_CONTROL: control,
			CACHE_OPTIONS: JSON.stringify(coordination),
			CACHE_VALUE: value,
			CACHE_DELAY: String(delay),
			CACHE_BLOCKED: String(blocked),
			CACHE_LABEL_RUNS: String(labelRuns),
		},
		stdout: 'pipe',
		stderr: 'pipe',
	});
}

async function until(predicate: () => Promise<boolean>) {
	const end = performance.now() + 6000;

	while (!(await predicate())) {
		if (performance.now() > end) {
			throw new Error('Cache process barrier timed out');
		}

		await Bun.sleep(10);
	}
}

async function result(child: ReturnType<typeof spawn>) {
	const [exit, output, errors] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);

	expect(errors).toBe('');
	expect(exit).toBe(0);

	return JSON.parse(output.trim());
}

describeRedis('bounded shared Redis cache coordination', () => {
	for (const action of ['exact', 'prefix', 'tag', 'clear', 'set'] as const) {
		test(`${action} invalidation fences an older in-flight fill`, async () => {
			const f = fixture();

			let release!: () => void;

			let started!: () => void;

			const ready = new Promise<void>((resolve) => {
				started = resolve;
			});

			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});

			try {
				const stale = new CacheRepository(f.stores[0])
					.tags('catalog')
					.remember('catalog?user=1', async () => {
						started();
						await gate;

						return 'old';
					});

				await ready;
				const other = f.stores[1];

				if (action === 'exact') {
					await other.invalidate('catalog?user=1');
				}

				if (action === 'prefix') {
					await other.invalidateByPrefix('catalog');
				}

				if (action === 'tag') {
					await other.flushTags(['catalog']);
				}

				if (action === 'clear') {
					await other.clear();
				}

				if (action === 'set') {
					await other.set('catalog?user=1', 'fresh');
				} else {
					await other.getOrSetTagged('catalog?user=1', async () => 'fresh', ['catalog']);
				}

				release();
				expect(await stale).toBe('old');
				expect(await f.stores[2].get<string>('catalog?user=1')).toBe('fresh');
			} finally {
				release();
				await f.close();
			}
		});
	}

	test('preserves exact/query-prefix matching, tag unions and unrelated entries', async () => {
		const f = fixture();

		try {
			const [a, b, c] = f.stores;

			await a.set('catalogue', 'untouched');
			await a.getOrSetTagged('catalog?x=1', async () => 1, ['one']);
			await b.getOrSetTagged('catalog?x=1', async () => 2, ['two']);
			expect(await c.flushTags(['two'])).toBeUndefined();
			expect(await c.get('catalog?x=1')).toBeUndefined();
			await a.set('catalog', 3);
			await b.set('catalog?x=2', 4);
			expect(await c.invalidateByPrefix('catalog')).toBeUndefined();
			expect(await c.get('catalog')).toBeUndefined();
			expect(await c.get('catalog?x=2')).toBeUndefined();
			expect(await a.get<string>('catalogue')).toBe('untouched');
		} finally {
			await f.close();
		}
	});

	test('new tags cannot join a fill started before their invalidation', async () => {
		const f = fixture();

		let release!: () => void;

		let start!: () => void;

		const ready = new Promise<void>((resolve) => {
			start = resolve;
		});

		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		try {
			const old = f.stores[0].getOrSetTagged(
				'item',
				async () => {
					start();
					await gate;

					return 'old';
				},
				['one'],
			);

			await ready;
			await f.stores[1].flushTags(['two']);
			expect(await f.stores[1].getOrSetTagged('item', async () => 'fresh', ['two'])).toBe('fresh');
			release();
			await old;
			expect(await f.stores[2].get<string>('item')).toBe('fresh');
			expect(await f.stores[2].flushTags(['one'])).toBeUndefined();
		} finally {
			release();
			await f.close();
		}
	});

	test('entries expire independently and storage has no 100-entry ceiling', async () => {
		const f = fixture(10_000, 2);

		try {
			for (let i = 0; i < 125; i++) {
				await f.stores[0].set(`item:${i}`, i);
			}

			await f.stores[1].set('short', 'expires', 60);
			await Bun.sleep(100);
			expect(await f.client.send('EXISTS', [f.keys.entry('short')])).toBe(0);
			for (let i = 0; i < 125; i++) {
				expect(await f.stores[2].get(`item:${i}`)).toBe(i);
			}
		} finally {
			await f.close();
		}
	});

	test('a flushed entry is gone while another store refills it', async () => {
		const f = fixture();

		const gate = Promise.withResolvers<void>();

		try {
			await f.stores[0].set('item', 'flushed', undefined, ['catalog']);
			await f.stores[0].flushTags(['catalog']);
			expect(await f.stores[2].get('item')).toBeUndefined();
			expect(await f.client.send('EXISTS', [f.keys.entry('item')])).toBe(1);

			const entered = Promise.withResolvers<void>();

			const fill = f.stores[0].getOrSetTagged(
				'item',
				async () => {
					entered.resolve();
					await gate.promise;

					return 'refilled';
				},
				['catalog'],
			);

			await entered.promise;
			expect(await f.client.send('EXISTS', [f.keys.entry('item')])).toBe(0);
			gate.resolve();
			expect(await fill).toBe('refilled');
		} finally {
			gate.resolve();
			await f.close();
		}
	});

	test('an entry that lacks a requested tag stays readable while it is refilled', async () => {
		const f = fixture();

		const gate = Promise.withResolvers<void>();

		try {
			await f.stores[0].set('item', 'kept', undefined, ['one']);

			const entered = Promise.withResolvers<void>();

			const fill = f.stores[0].getOrSetTagged(
				'item',
				async () => {
					entered.resolve();
					await gate.promise;

					return 'refilled';
				},
				['two'],
			);

			await entered.promise;
			expect(await f.stores[2].get<string>('item')).toBe('kept');
			gate.resolve();
			expect(await fill).toBe('refilled');
		} finally {
			gate.resolve();
			await f.close();
		}
	});

	test('flushing arbitrary missing tags allocates no metadata', async () => {
		const f = fixture();

		try {
			for (let i = 0; i < 150; i++) {
				await f.stores[0].flushTags([`missing-${i}`]);
				expect(await f.client.send('EXISTS', [f.keys.tag(`missing-${i}`)])).toBe(0);
			}
		} finally {
			await f.close();
		}
	});

	test('three processes share one renewable fill', async () => {
		// Healthy renewal spans more than three leases with room for a busy test
		// scheduler. Paused/expired owners are covered separately at the short bounds.
		const coordination: RedisCacheOptions = {
			...options,
			leaseMs: 1600,
			fillTimeoutMs: 16_000,
			waitTimeoutMs: 24_000,
			generationRetentionMs: 20_000,
		};

		const f = fixture(10_000, 10, coordination);

		try {
			f.children.push(
				...Array.from({ length: 3 }, () =>
					spawn(f.prefix, f.control, 'shared', 5200, false, coordination),
				),
			);
			await until(async () => Number(await f.client.get(`${f.control}:ready`)) === 3);
			await f.client.set(`${f.control}:start`, '1');
			expect(await Promise.all(f.children.map(result))).toEqual(['shared', 'shared', 'shared']);
			expect(await f.client.get(`${f.control}:started`)).toBe('1');
		} finally {
			await f.close();
		}
	});

	test('tag invalidation reaches a pending owner and two waiters in separate processes', async () => {
		const f = fixture();

		try {
			const owner = spawn(f.prefix, f.control, 'owner', 0, true, options, true);

			f.children.push(owner);
			await f.client.set(`${f.control}:start`, '1');
			await until(async () => (await f.client.get(`${f.control}:owner`)) === String(owner.pid));
			await f.stores[0].flushTags(['catalog']);
			// The flush takes the owner's lease: its next renewal aborts the first fill, and the
			// owner claims again and refills before any other process asks.
			await until(async () => Number(await f.client.get(`${f.control}:started`)) === 2);
			const waiters = Array.from({ length: 2 }, () => spawn(f.prefix, f.control, 'waiter', 100));

			f.children.push(...waiters);
			await f.client.set(`${f.control}:release`, '1');
			// Only the refill, which held its lease, publishes; the first fill's result never does.
			expect(await result(owner)).toBe('owner-2');
			expect(await Promise.all(waiters.map(result))).toEqual(['owner-2', 'owner-2']);
			expect(await f.stores[1].get<string>('catalog?user=1')).toBe('owner-2');
			expect(await f.client.get(`${f.control}:started`)).toBe('2');
		} finally {
			await f.close();
		}
	});

	test('three processes recover a killed owner without manual cleanup', async () => {
		const f = fixture();

		try {
			const owner = spawn(f.prefix, f.control, 'old', 0, true);

			f.children.push(owner);
			await f.client.set(`${f.control}:start`, '1');
			await until(async () => (await f.client.get(`${f.control}:owner`)) === String(owner.pid));
			owner.kill('SIGKILL');
			await owner.exited;
			const fresh = Array.from({ length: 2 }, () => spawn(f.prefix, f.control, 'fresh'));

			f.children.push(...fresh);
			expect(await Promise.all(fresh.map(result))).toEqual(['fresh', 'fresh']);
			expect(await f.stores[0].get<string>('catalog?user=1')).toBe('fresh');
			expect(await f.client.get(`${f.control}:started`)).toBe('2');
		} finally {
			await f.close();
		}
	});

	test("a paused stale process cannot overwrite or release its successor's lease", async () => {
		const f = fixture();

		try {
			const owner = spawn(f.prefix, f.control, 'old', 0, true);

			f.children.push(owner);
			await f.client.set(`${f.control}:start`, '1');
			await until(async () => (await f.client.get(`${f.control}:owner`)) === String(owner.pid));
			process.kill(owner.pid, 'SIGSTOP');
			await Bun.sleep(650);
			const fresh = Array.from({ length: 2 }, () => spawn(f.prefix, f.control, 'fresh', 1300));

			f.children.push(...fresh);
			await until(async () => Number(await f.client.get(`${f.control}:started`)) === 2);
			await f.client.set(`${f.control}:release`, '1');
			process.kill(owner.pid, 'SIGCONT');
			// The paused owner's lease ran out: it gives up its fill and reads its successor's value.
			expect(await result(owner)).toBe('fresh');
			expect(await Promise.all(fresh.map(result))).toEqual(['fresh', 'fresh']);
			expect(await f.client.get(`${f.control}:started`)).toBe('2');
			expect(await f.stores[0].get<string>('catalog?user=1')).toBe('fresh');
		} finally {
			await f.close();
		}
	});

	test('a completed loader returns its uncached value when publication discovers lost ownership', async () => {
		const f = fixture();

		// Select the publish-before-renewal path. Redis checks real lease ownership
		// atomically, even when the local heartbeat has not seen the replacement.
		jest.useFakeTimers({
			toFake: ['performance', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
		});
		try {
			const [owner, next, reader] = f.stores;

			for (const key of ['vacant', 'replaced']) {
				const result = await owner.getOrSetTagged(
					key,
					async (signal) => {
						expect(await f.client.del(f.keys.lease(key))).toBe(1);

						if (key === 'replaced') {
							expect(await next.getOrSetTagged(key, async () => 'fresh', [])).toBe('fresh');
						}

						expect(signal?.aborted).toBe(false);

						return 'late';
					},
					[],
				);

				expect(result).toBe('late');
				expect(await reader.get(key)).toBe(key === 'replaced' ? 'fresh' : undefined);
			}
		} finally {
			jest.useRealTimers();
			await f.close();
		}
	});

	test('a renewal that discovers a replacement aborts the loader and returns the successor value', async () => {
		const f = fixture();

		try {
			const [owner, next, reader] = f.stores;

			let calls = 0;

			const aborted = Promise.withResolvers<void>();

			let cancellation: unknown;

			const result = await owner.getOrSetTagged(
				'item',
				async (signal) => {
					calls++;

					if (!signal) {
						throw new Error('Expected the cache fill cancellation signal');
					}

					signal.addEventListener(
						'abort',
						() => {
							cancellation = signal.reason;
							aborted.resolve();
						},
						{ once: true },
					);
					await next.set('item', 'fresh');
					await aborted.promise;

					return 'late';
				},
				[],
			);

			expect(result).toBe('fresh');
			expect(cancellation).toEqual(new Error('Redis cache fill lease lost.'));
			expect(calls).toBe(1);
			expect(await reader.get('item')).toBe('fresh');
		} finally {
			await f.close();
		}
	});

	test('deadline aborts the loader, and ignored cancellation cannot publish later', async () => {
		const f = fixture();

		const store = new RedisCacheStore(
			redisUrl,
			10_000,
			{
				...options,
				leaseMs: 40,
				fillTimeoutMs: 120,
				maxConcurrentLoads: 10,
			},
			f.namespace,
		);

		let signal: AbortSignal | undefined;

		let release!: () => void;

		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		try {
			await expect(
				store.getOrSetTagged(
					'item',
					async (value) => {
						signal = value;
						await gate;

						return 'old';
					},
					[],
				),
			).rejects.toThrow('fill deadline');
			expect(signal?.aborted).toBe(true);
			expect(await f.stores[1].getOrSetTagged('item', async () => 'fresh', [])).toBe('fresh');
			release();
			await Bun.sleep(30);
			expect(await f.stores[2].get<string>('item')).toBe('fresh');
		} finally {
			release();
			store.close();
			await f.close();
		}
	});

	test('forever payloads and generation metadata have bounded retention', async () => {
		const f = fixture(null);

		const store = new RedisCacheStore(
			redisUrl,
			null,
			{
				...options,
				leaseMs: 30,
				fillTimeoutMs: 60,
				generationRetentionMs: 100,
			},
			f.namespace,
		);

		try {
			await store.getOrSetTagged('permanent', async () => 1, ['catalog']);
			expect(await store.get('permanent')).toBe(1);
			expect(Number(await f.client.send('PTTL', [f.keys.entry('permanent')]))).toBeGreaterThan(0);
			await Bun.sleep(150);
			expect(
				await f.client.send('EXISTS', [
					f.keys.entry('permanent'),
					f.keys.tag('catalog'),
					f.keys.prefix('permanent'),
				]),
			).toBe(0);
			expect(await store.get('permanent')).toBeUndefined();
			await store.flushTags(['catalog']);
			expect(await store.get('permanent')).toBeUndefined();
		} finally {
			store.close();
			await f.close();
		}
	});

	test('loader failure releases ownership and close aborts active fills', async () => {
		const f = fixture();

		try {
			await expect(
				f.stores[0].getOrSetTagged(
					'item',
					async () => {
						throw new Error('loader failed');
					},
					[],
				),
			).rejects.toThrow('loader failed');
			expect(await f.stores[1].getOrSetTagged('item', async () => 2, [])).toBe(2);
			let start!: () => void;

			const ready = new Promise<void>((resolve) => {
				start = resolve;
			});

			let signal: AbortSignal | undefined;

			const pending = f.stores[0].getOrSetTagged(
				'other',
				async (value) => {
					signal = value;
					start();

					return new Promise<never>(() => {});
				},
				[],
			);

			const rejected = pending.catch((error) => error);

			await ready;
			f.stores[0].close();
			expect((await rejected).message).toContain('closed');
			expect(signal?.aborted).toBe(true);
			await expect(f.stores[0].get('item')).rejects.toThrow('closed');
		} finally {
			await f.stores[1].clear();
			for (const store of f.stores) {
				store.close();
			}

			f.client.close();
		}
	});

	test('Redis unavailability rejects without invoking a process-local loader', async () => {
		const store = new RedisCacheStore('redis://127.0.0.1:1', 1000, {
			commandTimeoutMs: 150,
			maxConcurrentLoads: 10,
		});

		let called = false;

		const started = performance.now();

		try {
			await expect(
				store.getOrSetTagged(
					'item',
					async () => {
						called = true;

						return 1;
					},
					[],
				),
			).rejects.toThrow();
			expect(called).toBe(false);
			expect(performance.now() - started).toBeLessThan(2000);
		} finally {
			store.close();
		}
	});

	test('a nonresponding Redis connection is retired at each bounded command deadline', async () => {
		const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });

		const store = new RedisCacheStore(`redis://127.0.0.1:${server.port}`, 1000, {
			commandTimeoutMs: 120,
			maxConcurrentLoads: 10,
		});

		try {
			await expect(store.get('item')).rejects.toThrow('command deadline');
			await expect(store.get('item')).rejects.toThrow('command deadline');
		} finally {
			store.close();
			server.stop(true);
		}
	});

	test('a lost generation invalidates dependent values without resurrection', async () => {
		const f = fixture();

		try {
			await f.stores[0].set('item', 'orphan');
			await f.client.del(f.keys.prefix('item'));
			expect(await f.stores[1].get('item')).toBeUndefined();
			await f.stores[1].set('item?fresh=1', 'fresh');
			expect(await f.stores[2].get('item')).toBeUndefined();
			expect(await f.stores[2].get('item?fresh=1')).toBe('fresh');
		} finally {
			await f.close();
		}
	});

	test('unexpected Redis key types fail before altering cache data', async () => {
		const f = fixture();

		try {
			await f.stores[0].set('item', 'preserved');
			const generation = await f.client.get(f.keys.generation);

			await f.client.del(f.keys.generation);
			await f.client.send('LPUSH', [f.keys.generation, 'wrong-type']);
			await expect(f.stores[1].invalidate('item')).rejects.toThrow('Unexpected cache key type');
			await f.client.del(f.keys.generation);
			await f.client.set(f.keys.generation, String(generation));
			expect(await f.stores[2].get<string>('item')).toBe('preserved');
		} finally {
			await f.close();
		}
	});

	test('cache operations work when Redis ACL forbids keyspace enumeration', async () => {
		const f = fixture();

		const user = `cache-${crypto.randomUUID()}`;

		const password = crypto.randomUUID();

		const url = new URL(redisUrl);

		url.username = user;
		url.password = password;
		let restricted: RedisCacheStore | undefined;

		try {
			await f.client.send('ACL', [
				'SETUSER',
				user,
				'on',
				`>${password}`,
				`~${f.prefix}:*`,
				'+@all',
				'-keys',
				'-scan',
			]);
			restricted = new RedisCacheStore(
				url.href,
				1000,
				{ ...options, maxConcurrentLoads: 10 },
				f.namespace,
			);
			await restricted.getOrSetTagged('item', async () => 1, ['catalog']);
			expect(await restricted.get<number>('item')).toBe(1);
			expect(await restricted.flushTags(['catalog'])).toBeUndefined();
			await restricted.set('other?x=1', 2);
			expect(await restricted.invalidateByPrefix('other')).toBeUndefined();
			await restricted.clear();
		} finally {
			restricted?.close();
			await f.client.send('ACL', ['DELUSER', user]);
			await f.close();
		}
	});

	test('invalid TTL rejects before invoking business code', async () => {
		const f = fixture();

		let called = false;

		try {
			await expect(
				f.stores[0].getOrSetTagged(
					'item',
					async () => {
						called = true;

						return 1;
					},
					[],
					NaN,
				),
			).rejects.toThrow('ttlMs');
			expect(called).toBe(false);
		} finally {
			await f.close();
		}
	});
});
