import { describe, expect, test } from 'bun:test';

import { createCacheStore } from '#core/cache/createCacheStore';
import type { CacheStore } from '#core/cache/store';
import { runWithWorkspace } from '#core/workspace/workspaceContext';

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

const inWorkspace = <T>(work: () => Promise<T>): Promise<T> =>
	Promise.resolve(runWithWorkspace({ id: 5, slug: 'five' }, work));

const outside = <T>(work: () => Promise<T>): Promise<T> => work();

const tags = (prefix: string, count: number) =>
	Array.from({ length: count }, (_, index) => `${prefix}${index}`);

for (const driver of ['array', 'redis'] as const) {
	const suite = driver === 'redis' && !redisUrl ? describe.skip : describe;

	suite(`${driver} cache tag ownership`, () => {
		async function usingStore(
			run: (cache: CacheStore) => Promise<void>,
			workspaceScoped = true,
		): Promise<void> {
			const cache = createCacheStore({
				driver,
				ttlMs: 60_000,
				maxEntries: 100,
				redisUrl,
				namespace: `tag-ownership-${crypto.randomUUID()}:cache:v7:`,
				workspaceScoped,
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
			['outside a workspace', outside],
			['inside a workspace', inWorkspace],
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
						expect(await cache.getOrSetTagged('dashboard', load('unused'), [])).toBe('stored');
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

			test(`flushing a tag keeps the value under a key that does not carry it (${where})`, async () => {
				await usingStore((cache) =>
					within(async () => {
						await cache.set('dashboard', 'stored', null, ['projects']);
						const loading = Promise.withResolvers<void>();

						const release = Promise.withResolvers<string>();

						// This read asks for a tag the stored value lacks, and is still loading.
						const read = cache.getOrSetTagged(
							'dashboard',
							() => {
								loading.resolve();

								return release.promise;
							},
							['users'],
						);

						await loading.promise;
						await cache.flushTags(['users']);
						expect(await cache.get('dashboard')).toBe('stored');
						release.resolve('loaded');
						expect(await read).toBe('loaded');
						expect(await cache.get('dashboard')).toBe('stored');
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
				await expect(
					inWorkspace(() => cache.getOrSetTagged('wide', async () => 1, tags('t', 16))),
				).rejects.toThrow('Workspace-scoped cache entries support at most 15 tags');
			});

			await usingStore(async (cache) => {
				const entryLimit = 'Cache entries support at most 32 tags of 1024 bytes each.';

				await cache.set('long', 1, null, ['t'.repeat(1024)]);
				await expect(cache.set('long', 1, null, ['t'.repeat(1025)])).rejects.toThrow(entryLimit);
				await expect(cache.flushTags(['t'.repeat(1025)])).rejects.toThrow(
					'Cache tags support at most 1024 bytes each.',
				);
			}, false);
		});

		const keyLimit = 'Cache keys support at most 4064 UTF-8 bytes in a workspace-scoped cache.';

		const tagLimit = 'Cache tags support at most 992 UTF-8 bytes in a workspace-scoped cache.';

		const malformed = 'Cache keys and tags must be well-formed Unicode (no lone surrogates).';

		const loneSurrogate = '\u{1F600}'.slice(0, 1);

		for (const [where, within] of [
			['outside a workspace', outside],
			['inside a workspace', inWorkspace],
		] as const) {
			test(`keys up to the documented limit are stored and flushed, longer ones refused (${where})`, async () => {
				await usingStore((cache) =>
					within(async () => {
						for (const bytes of [4063, 4064]) {
							const key = 'k'.repeat(bytes);

							await cache.set(key, bytes);
							expect(await cache.get(key)).toBe(bytes);
							expect(await cache.getOrSetTagged(key, async () => -1, [])).toBe(bytes);
							expect(await cache.invalidate(key)).toBe(true);
							expect(await cache.get(key)).toBeUndefined();
							await cache.set(key, bytes);
							await cache.invalidateByPrefix(key);
							expect(await cache.get(key)).toBeUndefined();
						}

						const over = 'k'.repeat(4065);

						await expect(cache.set(over, 1)).rejects.toThrow(keyLimit);
						await expect(cache.get(over)).rejects.toThrow(keyLimit);
						await expect(cache.getOrSetTagged(over, async () => 1, [])).rejects.toThrow(keyLimit);
						await expect(cache.getOrSetTagged(over, async () => 1, ['t'])).rejects.toThrow(
							keyLimit,
						);
						await expect(cache.invalidate(over)).rejects.toThrow(keyLimit);
						await expect(cache.invalidateByPrefix(over)).rejects.toThrow(keyLimit);
						// A multi-byte character counts by its UTF-8 length.
						await expect(cache.set(`${'k'.repeat(4062)}é`, 1)).resolves.toBeUndefined();
						await expect(cache.set(`${'k'.repeat(4063)}é`, 1)).rejects.toThrow(keyLimit);
					}),
				);
			});

			test(`tags up to the documented limit are stored and flushed, longer ones refused (${where})`, async () => {
				await usingStore((cache) =>
					within(async () => {
						for (const bytes of [991, 992]) {
							const tag = 't'.repeat(bytes);

							await cache.set('tagged', bytes, null, [tag]);
							expect(await cache.getOrSetTagged('tagged', async () => -1, [tag])).toBe(bytes);
							expect(await cache.flushTags([tag])).toBeUndefined();
							expect(await cache.get('tagged')).toBeUndefined();
						}

						const over = 't'.repeat(993);

						await expect(cache.set('tagged', 1, null, [over])).rejects.toThrow(tagLimit);
						await expect(cache.getOrSetTagged('tagged', async () => 1, [over])).rejects.toThrow(
							tagLimit,
						);
						await expect(cache.flushTags([over])).rejects.toThrow(tagLimit);
					}),
				);
			});

			test(`a key or tag with a lone surrogate is refused before the store sees it (${where})`, async () => {
				await usingStore((cache) =>
					within(async () => {
						const key = `report:${loneSurrogate}`;

						await expect(cache.set(key, 1)).rejects.toThrow(malformed);
						await expect(cache.get(key)).rejects.toThrow(malformed);
						await expect(cache.getOrSetTagged(key, async () => 1, [])).rejects.toThrow(malformed);
						await expect(cache.invalidate(key)).rejects.toThrow(malformed);
						await expect(cache.invalidateByPrefix(key)).rejects.toThrow(malformed);
						await expect(cache.set('report', 1, null, [`tag:${loneSurrogate}`])).rejects.toThrow(
							malformed,
						);
						await expect(cache.flushTags([`tag:${loneSurrogate}`])).rejects.toThrow(malformed);
						// A well-formed pair of surrogates is an ordinary character.
						await cache.set('report:\u{1F600}', 1, null, ['tag:\u{1F600}']);
						expect(await cache.get('report:\u{1F600}')).toBe(1);
						await cache.flushTags(['tag:\u{1F600}']);
						expect(await cache.get('report:\u{1F600}')).toBeUndefined();
					}),
				);
			});
		}

		test('an unscoped store refuses lone surrogates and keeps the full limits', async () => {
			await usingStore(async (cache) => {
				const key = `k${loneSurrogate}`;

				await expect(cache.set(key, 1)).rejects.toThrow(malformed);
				await expect(cache.get(key)).rejects.toThrow(malformed);
				await expect(cache.getOrSetTagged(key, async () => 1, [])).rejects.toThrow(malformed);
				await expect(cache.getOrSetTagged(key, async () => 1, ['t'])).rejects.toThrow(malformed);
				await expect(cache.invalidate(key)).rejects.toThrow(malformed);
				await expect(cache.invalidateByPrefix(key)).rejects.toThrow(malformed);
				await expect(cache.set('k', 1, null, [`t${loneSurrogate}`])).rejects.toThrow(malformed);
				await expect(cache.flushTags([`t${loneSurrogate}`])).rejects.toThrow(malformed);
				await cache.set('k', 1, null, ['t'.repeat(1024)]);
				await cache.flushTags(['t'.repeat(1024)]);
				expect(await cache.get('k')).toBeUndefined();
			}, false);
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
