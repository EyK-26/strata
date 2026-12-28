import { describe, expect, test } from 'bun:test';

import { createCacheStore } from '#core/cache/createCacheStore';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import type { CacheStore } from '#core/cache/store';
import {
	isWorkspaceCacheScope,
	resolveWorkspaceCacheScope,
	runInCacheScope,
	workspaceCacheScope,
} from '#core/cache/workspaceCacheScope';
import { InvalidateCacheTagsJob } from '#core/jobs/invalidateCacheTagsJob';
import { runWithWorkspace, type WorkspaceContext } from '#core/workspace/workspaceContext';

import { ScopedCacheStore } from '../../src/core/cache/scopedCacheStore';

const workspace = (id: number): WorkspaceContext => ({ id, slug: `t${id}` }) as WorkspaceContext;

const asWorkspace = <T>(id: number, work: () => Promise<T>): Promise<T> =>
	Promise.resolve(runWithWorkspace(workspace(id), work));

const arrayStore = (): CacheStore => new SimpleCache(60_000, 100);

describe('workspaceCacheScope', () => {
	test('names a workspace partition and rejects invalid workspace ids', () => {
		expect(workspaceCacheScope({ id: 7 })).toBe('workspace:7');

		for (const id of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
			expect(() => workspaceCacheScope({ id })).toThrow('positive integer workspace id');
		}
	});

	test('recognises only canonical workspace scopes', () => {
		expect(isWorkspaceCacheScope('workspace:12')).toBe(true);

		for (const scope of [
			'workspace:0',
			'workspace:01',
			'workspace:',
			'workspace:1:x',
			'other:1',
			1,
			null,
		]) {
			expect(isWorkspaceCacheScope(scope)).toBe(false);
		}
	});

	test('resolves the ambient workspace, or the application-wide cache outside one', async () => {
		expect(resolveWorkspaceCacheScope()).toBeNull();
		expect(await asWorkspace(3, async () => resolveWorkspaceCacheScope())).toBe('workspace:3');
	});

	test('an explicit scope overrides the ambient workspace, including the global scope', async () => {
		expect(await runInCacheScope('workspace:9', async () => resolveWorkspaceCacheScope())).toBe(
			'workspace:9',
		);
		expect(
			await asWorkspace(3, () => runInCacheScope(null, async () => resolveWorkspaceCacheScope())),
		).toBeNull();
		expect(
			await asWorkspace(3, () =>
				runInCacheScope('workspace:4', async () => resolveWorkspaceCacheScope()),
			),
		).toBe('workspace:4');
	});

	test('refuses scopes that are not workspace partitions', () => {
		for (const scope of ['workspace:0', 'global', 'workspace:1:all', '']) {
			expect(() => runInCacheScope(scope, async () => undefined)).toThrow(
				'Invalid workspace cache scope.',
			);
		}
	});
});

describe('ScopedCacheStore', () => {
	const scoped = () => {
		const inner = arrayStore();

		return { inner, store: new ScopedCacheStore(inner, resolveWorkspaceCacheScope) };
	};

	test('isolates keys between workspaces and from the application-wide cache', async () => {
		const { inner, store } = scoped();

		await asWorkspace(1, () => store.set('/invoices', 'one'));
		await asWorkspace(2, () => store.set('/invoices', 'two'));
		await store.set('/invoices', 'global');

		expect(await asWorkspace(1, () => store.get('/invoices'))).toBe('one');
		expect(await asWorkspace(2, () => store.get('/invoices'))).toBe('two');
		expect(await store.get('/invoices')).toBe('global');
		expect(await inner.get('global:/invoices')).toBe('global');
		expect(await inner.get('/invoices')).toBeUndefined();
		expect(await inner.get('workspace:1:/invoices')).toBe('one');
	});

	test('memoizes loaders per workspace', async () => {
		const { store } = scoped();

		let calls = 0;

		const load = async () => ++calls;

		expect(await asWorkspace(1, () => store.getOrSetTagged('count', load, []))).toBe(1);
		expect(await asWorkspace(1, () => store.getOrSetTagged('count', load, []))).toBe(1);
		expect(await asWorkspace(2, () => store.getOrSetTagged('count', load, []))).toBe(2);
		expect(await store.getOrSetTagged('count', load, [])).toBe(3);
	});

	test('flushes a tag only within the current workspace', async () => {
		const { store } = scoped();

		const cache = new CacheRepository(store);

		await asWorkspace(1, () => cache.tags('orgs').remember('/orgs', async () => 'one'));
		await asWorkspace(2, () => cache.tags('orgs').remember('/orgs', async () => 'two'));
		await cache.tags('orgs').remember('/orgs', async () => 'global');

		await asWorkspace(1, () => cache.tags('orgs').flush());

		expect(await asWorkspace(1, () => cache.get('/orgs'))).toBeUndefined();
		expect(await asWorkspace(2, () => cache.get('/orgs'))).toBe('two');
		expect(await cache.get('/orgs')).toBe('global');
	});

	test('a tag flush outside any workspace reaches every partition', async () => {
		const { store } = scoped();

		const cache = new CacheRepository(store);

		await asWorkspace(1, () => cache.tags('orgs').remember('/orgs', async () => 'one'));
		await asWorkspace(2, () => cache.tags('orgs').remember('/orgs', async () => 'two'));
		await asWorkspace(2, () => cache.tags('users').remember('/users', async () => 'two'));
		await cache.tags('orgs').remember('/orgs', async () => 'global');

		await cache.tags('orgs').flush();

		expect(await cache.get('/orgs')).toBeUndefined();
		expect(await asWorkspace(1, () => cache.get('/orgs'))).toBeUndefined();
		expect(await asWorkspace(2, () => cache.get('/orgs'))).toBeUndefined();
		expect(await asWorkspace(2, () => cache.get('/users'))).toBe('two');
	});

	test('tags written in a workspace are also reached by a flush outside any workspace', async () => {
		const { store } = scoped();

		await asWorkspace(1, () => store.set('/report', 'r1', undefined, ['reports']));

		expect(await store.flushTags(['reports'])).toBeUndefined();
		expect(await asWorkspace(1, () => store.get('/report'))).toBeUndefined();
	});

	test('tags are scoped to the workspace that wrote them', async () => {
		const { store } = scoped();

		await asWorkspace(1, () => store.set('/report', 'r1', undefined, ['reports']));
		await asWorkspace(2, () => store.set('/report', 'r2', undefined, ['reports']));

		expect(await asWorkspace(2, () => store.flushTags(['reports']))).toBeUndefined();
		expect(await asWorkspace(1, () => store.get('/report'))).toBe('r1');
		expect(await asWorkspace(2, () => store.get('/report'))).toBeUndefined();
	});

	test('invalidates keys and prefixes only within the current workspace', async () => {
		const { store } = scoped();

		for (const id of [1, 2]) {
			await asWorkspace(id, async () => {
				await store.set('/orgs', id);
				await store.set('/orgs?page=2', id);
				await store.set('/users', id);
			});
		}

		expect(await asWorkspace(1, () => store.invalidateByPrefix('/orgs'))).toBeUndefined();
		expect(await asWorkspace(1, () => store.invalidate('/users'))).toBe(true);

		for (const key of ['/orgs', '/orgs?page=2', '/users']) {
			expect(await asWorkspace(1, () => store.get(key))).toBeUndefined();
			expect(await asWorkspace(2, () => store.get(key))).toBe(2);
		}
	});

	test('a workspace clear removes only its own partition; a global clear removes everything', async () => {
		const { store } = scoped();

		await asWorkspace(1, () => store.set('a', 1));
		await asWorkspace(1, () => store.getOrSetTagged('b', async () => 1, []));
		await asWorkspace(2, () => store.set('a', 2));
		await store.set('a', 'global');

		await asWorkspace(1, () => store.clear());

		expect(await asWorkspace(1, () => store.get('a'))).toBeUndefined();
		expect(await asWorkspace(1, () => store.get('b'))).toBeUndefined();
		expect(await asWorkspace(2, () => store.get('a'))).toBe(2);
		expect(await store.get('a')).toBe('global');

		await store.clear();

		expect(await asWorkspace(2, () => store.get('a'))).toBeUndefined();
	});
});

describe('ScopedCacheStore tag capacity', () => {
	const limited = () => new ScopedCacheStore(arrayStore(), resolveWorkspaceCacheScope);

	const tags = (count: number) => Array.from({ length: count }, (_, index) => `tag-${index}`);

	const message =
		'Workspace-scoped cache entries support at most 15 tags (each tag is kept per workspace and across workspaces); received 16.';

	test('accepts up to the application tag limit inside a workspace', async () => {
		const store = limited();

		await asWorkspace(1, () => store.set('/at-limit', 'ok', null, tags(15)));

		expect(await asWorkspace(1, () => store.get('/at-limit'))).toBe('ok');
	});

	test('rejects writes over the limit with an actionable message before loading', async () => {
		const store = limited();

		let loads = 0;

		await expect(asWorkspace(1, () => store.set('/over', 'x', null, tags(16)))).rejects.toThrow(
			message,
		);
		await expect(
			asWorkspace(1, () =>
				store.getOrSetTagged(
					'/over',
					async () => {
						loads++;

						return 'x';
					},
					tags(16),
				),
			),
		).rejects.toThrow(message);
		expect(loads).toBe(0);
	});

	test('counts distinct tags only', async () => {
		const store = limited();

		await asWorkspace(1, () => store.set('/dupes', 'ok', null, [...tags(15), ...tags(15)]));

		expect(await asWorkspace(1, () => store.get('/dupes'))).toBe('ok');
	});

	test('outside a workspace each tag is stored once, so the entry limit applies directly', async () => {
		const store = limited();

		await store.set('/global', 'ok', null, tags(32));
		expect(await store.flushTags(['tag-31'])).toBeUndefined();
		expect(await store.get('/global')).toBeUndefined();
		await expect(store.set('/global', 'x', null, tags(33))).rejects.toThrow(
			'Cache entries support at most 32 tags of 1024 bytes each.',
		);
	});
});

describe('createCacheStore workspace scoping', () => {
	const options = { driver: 'array' as const, ttlMs: 60_000, maxEntries: 10 };

	test('partitions by workspace by default', async () => {
		const store = createCacheStore(options);

		expect(store).toBeInstanceOf(ScopedCacheStore);

		await asWorkspace(1, () => store.set('k', 'one'));

		expect(await asWorkspace(2, () => store.get('k'))).toBeUndefined();
		expect(await asWorkspace(1, () => store.get('k'))).toBe('one');
	});

	test('workspaceScoped: false shares one cache across workspaces', async () => {
		const store = createCacheStore({ ...options, workspaceScoped: false });

		expect(store).not.toBeInstanceOf(ScopedCacheStore);

		await asWorkspace(1, () => store.set('k', 'one'));

		expect(await asWorkspace(2, () => store.get('k'))).toBe('one');
	});

	test('rejects a non-boolean workspaceScoped option', () => {
		expect(() =>
			createCacheStore({ ...options, workspaceScoped: 'no' as unknown as boolean }),
		).toThrow('Cache workspaceScoped must be a boolean.');
	});
});

describe('InvalidateCacheTagsJob workspace scope', () => {
	const seed = async (cache: CacheRepository) => {
		await asWorkspace(1, () => cache.tags('orgs').remember('/orgs', async () => 'one'));
		await asWorkspace(2, () => cache.tags('orgs').remember('/orgs', async () => 'two'));
		await cache.tags('orgs').remember('/orgs', async () => 'global');
	};

	test('flushes the partition recorded in the payload without ambient workspace context', async () => {
		const cache = new CacheRepository(
			createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 10 }),
		);

		await seed(cache);
		await new InvalidateCacheTagsJob(cache).handle({ tags: ['orgs'], scope: 'workspace:1' });

		expect(await asWorkspace(1, () => cache.get('/orgs'))).toBeUndefined();
		expect(await asWorkspace(2, () => cache.get('/orgs'))).toBe('two');
		expect(await cache.get('/orgs')).toBe('global');
	});

	test('a null scope (a write outside any workspace) flushes the tags in every partition', async () => {
		const cache = new CacheRepository(
			createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 10 }),
		);

		await seed(cache);
		await new InvalidateCacheTagsJob(cache).handle({ tags: ['orgs'], scope: null });

		expect(await cache.get('/orgs')).toBeUndefined();
		expect(await asWorkspace(1, () => cache.get('/orgs'))).toBeUndefined();
		expect(await asWorkspace(2, () => cache.get('/orgs'))).toBeUndefined();
	});

	test('rejects a payload without a scope instead of flushing', async () => {
		const cache = new CacheRepository(
			createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 10 }),
		);

		await seed(cache);
		const payload = JSON.parse('{"tags":["orgs"]}');

		await expect(
			asWorkspace(2, () => new InvalidateCacheTagsJob(cache).handle(payload)),
		).rejects.toThrow('Invalid workspace cache scope.');

		expect(await asWorkspace(2, () => cache.get('/orgs'))).toBe('two');
	});

	test('rejects a forged scope', async () => {
		const cache = new CacheRepository(
			createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 10 }),
		);

		await expect(
			new InvalidateCacheTagsJob(cache).handle({ tags: ['orgs'], scope: 'workspace:1:tag:x' }),
		).rejects.toThrow('Invalid workspace cache scope.');
	});
});

const redisUrl = process.env.REDIS_URL?.trim() ?? '';

(redisUrl ? describe : describe.skip)('workspace-scoped redis cache', () => {
	test('isolates workspaces and clears one partition on a shared redis store', async () => {
		const store = createCacheStore({
			driver: 'redis',
			ttlMs: 60_000,
			maxEntries: 100,
			redisUrl,
			namespace: `workspace-scope-${crypto.randomUUID()}:cache:v7:`,
		});

		const cache = new CacheRepository(store);

		try {
			await asWorkspace(1, () => cache.tags('orgs').remember('/orgs', async () => 'one'));
			await asWorkspace(2, () => cache.tags('orgs').remember('/orgs', async () => 'two'));

			expect(await asWorkspace(1, () => cache.get('/orgs'))).toBe('one');

			await asWorkspace(1, () => cache.tags('orgs').flush());

			expect(await asWorkspace(1, () => cache.get('/orgs'))).toBeUndefined();
			expect(await asWorkspace(2, () => cache.get('/orgs'))).toBe('two');

			await asWorkspace(2, () => cache.tags('orgs').remember('/orgs', async () => 'two again'));
			await asWorkspace(3, () => cache.tags('orgs').remember('/orgs', async () => 'three'));
			await cache.tags('orgs').flush();

			expect(await asWorkspace(2, () => cache.get('/orgs'))).toBeUndefined();
			expect(await asWorkspace(3, () => cache.get('/orgs'))).toBeUndefined();

			await expect(
				asWorkspace(2, () =>
					store.set(
						'/many',
						'x',
						null,
						Array.from({ length: 16 }, (_, index) => `t${index}`),
					),
				),
			).rejects.toThrow('Workspace-scoped cache entries support at most 15 tags');

			await asWorkspace(2, () => store.set('/other', 'x'));
			await asWorkspace(2, () => store.clear());

			expect(await asWorkspace(2, () => cache.get('/orgs'))).toBeUndefined();
			expect(await asWorkspace(2, () => cache.get('/other'))).toBeUndefined();
		} finally {
			await store.clear();
			await store.close?.();
		}
	});
});

/** Global names that spell another partition's physical key or tag must stay global. */
async function assertNoGlobalWorkspaceCollision(store: CacheStore): Promise<void> {
	await store.set('workspace:5:report', 'global');
	await asWorkspace(5, () => store.set('report', 'workspace five'));

	expect(await store.get('workspace:5:report')).toBe('global');
	expect(await asWorkspace(5, () => store.get('report'))).toBe('workspace five');

	// Global key and prefix invalidations stay in the application-wide cache.
	await asWorkspace(5, () => store.set('report?page=2', 'workspace page two'));
	expect(await store.invalidateByPrefix('workspace:5:report')).toBeUndefined();
	expect(await store.invalidate('workspace:5:report?page=2')).toBe(false);
	expect(await asWorkspace(5, () => store.get('report'))).toBe('workspace five');
	expect(await asWorkspace(5, () => store.get('report?page=2'))).toBe('workspace page two');

	// Global tags that spell a workspace tag, the cross-partition alias or the membership tag.
	await asWorkspace(5, () => store.set('tagged', 'workspace tagged', null, ['orders']));
	for (const tag of ['workspace:5:tag:orders', 'scope:*:tag:orders', 'workspace:5:all']) {
		expect(await store.flushTags([tag])).toBeUndefined();
	}

	expect(await asWorkspace(5, () => store.get('tagged'))).toBe('workspace tagged');

	await store.set('global-tagged', 'global tagged', null, ['workspace:5:all']);
	await asWorkspace(5, () => store.clear());

	expect(await store.get('global-tagged')).toBe('global tagged');
}

describe('global and workspace cache names never collide', () => {
	test('array store', async () => {
		await assertNoGlobalWorkspaceCollision(
			new ScopedCacheStore(arrayStore(), resolveWorkspaceCacheScope),
		);
	});

	(redisUrl ? test : test.skip)('redis store', async () => {
		const store = createCacheStore({
			driver: 'redis',
			ttlMs: 60_000,
			maxEntries: 100,
			redisUrl,
			namespace: `workspace-collision-${crypto.randomUUID()}:cache:v7:`,
		});

		try {
			await assertNoGlobalWorkspaceCollision(store);
		} finally {
			await store.clear();
			await store.close?.();
		}
	});
});

test('a scope that could spell a global or alias name is refused', async () => {
	for (const scope of ['global:1', 'scope:*:x']) {
		const store = new ScopedCacheStore(arrayStore(), () => scope);

		await expect(Promise.resolve().then(() => store.get('k'))).rejects.toThrow(
			'Cache scope collides with a reserved cache namespace.',
		);
	}
});
