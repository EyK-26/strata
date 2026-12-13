import { describe, expect, test } from 'bun:test';

import { createCacheStore } from '@getstrata/core/cache/createCacheStore';
import type { CacheStore } from '@getstrata/core/cache/store';
import { runWithTenant } from '@getstrata/core/tenant/tenantContext';

/**
 * An entry's tags are the tags of the write that stored its value. A later write replaces
 * them, reads never change them, and a tagged read is served only by a value that carries
 * every tag it asks for. Every driver enforces the same tag limit.
 */
const redisUrl = process.env.REDIS_URL?.trim() ?? '';

function deferred<T>() {
	let resolve!: (value: T) => void;

	const promise = new Promise<T>((done) => {
		resolve = done;
	});

	return { promise, resolve };
}

const inTenant = <T>(work: () => Promise<T>): Promise<T> =>
	Promise.resolve(runWithTenant({ id: 5, slug: 'five' }, work));

const outside = <T>(work: () => Promise<T>): Promise<T> => work();

const tags = (prefix: string, count: number) =>
	Array.from({ length: count }, (_, index) => `${prefix}${index}`);

for (const driver of ['array', 'redis'] as const) {
	const suite = driver === 'redis' && !redisUrl ? describe.skip : describe;

	suite(`${driver} cache tag ownership`, () => {
		async function usingStore(
			run: (cache: CacheStore) => Promise<void>,
			tenantScoped = true,
		): Promise<void> {
			const cache = createCacheStore({
				driver,
				ttlMs: 60_000,
				maxEntries: 100,
				redisUrl,
				namespace: `tag-ownership-${crypto.randomUUID()}:cache:v5:`,
				tenantScoped,
			});

			try {
				await run(cache);
			} finally {
				try {
					await cache.clear();
				} finally {
					await cache.close?.();
				}
			}
		}

		for (const [where, within] of [
			['outside a tenant', outside],
			['inside a tenant', inTenant],
		] as const) {
			test(`a write replaces the tags of the value it overwrites (${where})`, async () => {
				await usingStore((cache) =>
					within(async () => {
						await cache.set('report', 'first', null, ['projects']);
						await cache.set('report', 'second', null, ['tasks']);

						expect(await cache.flushTags(['projects'])).toBeUndefined();
						expect(await cache.get('report')).toBe('second');
						expect(await cache.flushTags(['tasks'])).toBeUndefined();
						expect(await cache.get('report')).toBeUndefined();
					}),
				);
			});

			test(`a tagged read is served only by a value carrying every requested tag (${where})`, async () => {
				await usingStore((cache) =>
					within(async () => {
						let loads = 0;

						const load = (value: string) => async () => {
							loads++;

							return value;
						};

						await cache.set('dashboard', 'stored', null, ['projects', 'tasks']);
						expect(await cache.getOrSetTagged('dashboard', load('unused'), ['projects'])).toBe(
							'stored',
						);
						expect(await cache.getOrSet('dashboard', load('unused'))).toBe('stored');
						expect(loads).toBe(0);

						// The stored value lacks `users`, so it cannot serve this read. The read
						// loads and its value replaces the entry, tagged only with `users`.
						expect(await cache.getOrSetTagged('dashboard', load('loaded'), ['users'])).toBe(
							'loaded',
						);
						expect(loads).toBe(1);
						expect(await cache.flushTags(['projects', 'tasks'])).toBeUndefined();
						expect(await cache.get('dashboard')).toBe('loaded');
						expect(await cache.flushTags(['users'])).toBeUndefined();
					}),
				);
			});

			test(`rewriting a key with a new tag each time never reaches the tag limit (${where})`, async () => {
				await usingStore((cache) =>
					within(async () => {
						for (let write = 0; write < 40; write++) {
							await cache.set('feed', write, null, [`user:${write}`]);
						}

						expect(await cache.getOrSetTagged('feed', async () => -1, ['user:39'])).toBe(39);
						expect(await cache.flushTags(['user:0'])).toBeUndefined();
						expect(await cache.flushTags(['user:39'])).toBeUndefined();
					}),
				);
			});
		}

		test('every driver refuses the same tags', async () => {
			await usingStore(async (cache) => {
				const entryLimit = 'Cache entries support at most 32 tags of 1024 bytes each.';

				await cache.set('wide', 1, null, tags('t', 32));
				await expect(cache.set('wide', 1, null, tags('t', 33))).rejects.toThrow(entryLimit);
				await expect(cache.set('long', 1, null, ['t'.repeat(1025)])).rejects.toThrow(entryLimit);
				await expect(
					inTenant(() => cache.getOrSetTagged('wide', async () => 1, tags('t', 16))),
				).rejects.toThrow('Tenant-scoped cache entries support at most 15 tags');
			});
		});

		test('a value loaded for concurrent callers carries every caller tag', async () => {
			await usingStore(async (cache) => {
				const started = deferred<void>();

				const release = deferred<string>();

				const first = cache.getOrSetTagged(
					'summary',
					async () => {
						started.resolve();

						return release.promise;
					},
					['projects'],
				);

				await started.promise;
				const second = cache.getOrSetTagged('summary', async () => 'second', ['tasks']);

				release.resolve('first');
				await Promise.all([first, second]);

				let loads = 0;

				await cache.getOrSetTagged(
					'summary',
					async () => {
						loads++;

						return 'reloaded';
					},
					['projects', 'tasks'],
				);
				expect(loads).toBe(0);
			}, false);
		});

		test('a caller whose tags would push a shared fill over the limit loads for itself', async () => {
			await usingStore(async (cache) => {
				const started = deferred<void>();

				const release = deferred<string>();

				const first = cache.getOrSetTagged(
					'catalog',
					async () => {
						started.resolve();

						return release.promise;
					},
					tags('a', 20),
				);

				await started.promise;
				// Joining would give the shared value 40 tags. This caller is not made to
				// wait for, or fail because of, a fill it cannot join.
				expect(await cache.getOrSetTagged('catalog', async () => 'own', tags('b', 20))).toBe('own');

				release.resolve('shared');
				expect(await first).toBe('shared');
				expect(await cache.get('catalog')).toBe('shared');
				expect(await cache.flushTags(['b0'])).toBeUndefined();
				expect(await cache.flushTags(['a0'])).toBeUndefined();
			}, false);
		});
	});
}
