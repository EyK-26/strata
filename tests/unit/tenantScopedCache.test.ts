import { describe, expect, test } from 'bun:test';

import { createCacheStore } from '@getstrata/core/cache/createCacheStore';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import type { CacheStore } from '@getstrata/core/cache/store';
import {
	isTenantCacheScope,
	resolveTenantCacheScope,
	runInCacheScope,
	tenantCacheScope,
} from '@getstrata/core/cache/tenantCacheScope';
import { InvalidateCacheTagsJob } from '@getstrata/core/jobs/invalidateCacheTagsJob';
import { runWithTenant, type TenantContext } from '@getstrata/core/tenant/tenantContext';

import { ScopedCacheStore } from '../../src/core/cache/scopedCacheStore';

const tenant = (id: number): TenantContext => ({ id, slug: `t${id}` }) as TenantContext;

const asTenant = <T>(id: number, work: () => Promise<T>): Promise<T> =>
	Promise.resolve(runWithTenant(tenant(id), work));

const arrayStore = (): CacheStore => new SimpleCacheStore(new SimpleCache(60_000, 100));

describe('tenantCacheScope', () => {
	test('names a tenant partition and rejects invalid tenant ids', () => {
		expect(tenantCacheScope({ id: 7 })).toBe('tenant:7');

		for (const id of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
			expect(() => tenantCacheScope({ id })).toThrow('positive integer tenant id');
		}
	});

	test('recognises only canonical tenant scopes', () => {
		expect(isTenantCacheScope('tenant:12')).toBe(true);

		for (const scope of ['tenant:0', 'tenant:01', 'tenant:', 'tenant:1:x', 'other:1', 1, null]) {
			expect(isTenantCacheScope(scope)).toBe(false);
		}
	});

	test('resolves the ambient tenant, or the application-wide cache outside one', async () => {
		expect(resolveTenantCacheScope()).toBeNull();
		expect(await asTenant(3, async () => resolveTenantCacheScope())).toBe('tenant:3');
	});

	test('an explicit scope overrides the ambient tenant, including the global scope', async () => {
		expect(await runInCacheScope('tenant:9', async () => resolveTenantCacheScope())).toBe(
			'tenant:9',
		);
		expect(
			await asTenant(3, () => runInCacheScope(null, async () => resolveTenantCacheScope())),
		).toBeNull();
		expect(
			await asTenant(3, () => runInCacheScope('tenant:4', async () => resolveTenantCacheScope())),
		).toBe('tenant:4');
	});

	test('refuses scopes that are not tenant partitions', () => {
		for (const scope of ['tenant:0', 'global', 'tenant:1:all', '']) {
			expect(() => runInCacheScope(scope, async () => undefined)).toThrow(
				'Invalid tenant cache scope.',
			);
		}
	});
});

describe('ScopedCacheStore', () => {
	const scoped = () => {
		const inner = arrayStore();

		return { inner, store: new ScopedCacheStore(inner, resolveTenantCacheScope) };
	};

	test('isolates keys between tenants and from the application-wide cache', async () => {
		const { inner, store } = scoped();

		await asTenant(1, () => store.set('/invoices', 'one'));
		await asTenant(2, () => store.set('/invoices', 'two'));
		await store.set('/invoices', 'global');

		expect(await asTenant(1, () => store.get('/invoices'))).toBe('one');
		expect(await asTenant(2, () => store.get('/invoices'))).toBe('two');
		expect(await store.get('/invoices')).toBe('global');
		expect(await inner.get('global:/invoices')).toBe('global');
		expect(await inner.get('/invoices')).toBeUndefined();
		expect(await inner.get('tenant:1:/invoices')).toBe('one');
	});

	test('memoizes loaders per tenant', async () => {
		const { store } = scoped();

		let calls = 0;

		const load = async () => ++calls;

		expect(await asTenant(1, () => store.getOrSet('count', load))).toBe(1);
		expect(await asTenant(1, () => store.getOrSet('count', load))).toBe(1);
		expect(await asTenant(2, () => store.getOrSet('count', load))).toBe(2);
		expect(await store.getOrSet('count', load)).toBe(3);
	});

	test('flushes a tag only within the current tenant', async () => {
		const { store } = scoped();

		const cache = new CacheRepository(store);

		await asTenant(1, () => cache.tags('orgs').remember('/orgs', async () => 'one'));
		await asTenant(2, () => cache.tags('orgs').remember('/orgs', async () => 'two'));
		await cache.tags('orgs').remember('/orgs', async () => 'global');

		await asTenant(1, () => cache.tags('orgs').flush());

		expect(await asTenant(1, () => cache.get('/orgs'))).toBeUndefined();
		expect(await asTenant(2, () => cache.get('/orgs'))).toBe('two');
		expect(await cache.get('/orgs')).toBe('global');
	});

	test('a tag flush outside any tenant reaches every partition', async () => {
		const { store } = scoped();

		const cache = new CacheRepository(store);

		await asTenant(1, () => cache.tags('orgs').remember('/orgs', async () => 'one'));
		await asTenant(2, () => cache.tags('orgs').remember('/orgs', async () => 'two'));
		await asTenant(2, () => cache.tags('users').remember('/users', async () => 'two'));
		await cache.tags('orgs').remember('/orgs', async () => 'global');

		await cache.tags('orgs').flush();

		expect(await cache.get('/orgs')).toBeUndefined();
		expect(await asTenant(1, () => cache.get('/orgs'))).toBeUndefined();
		expect(await asTenant(2, () => cache.get('/orgs'))).toBeUndefined();
		expect(await asTenant(2, () => cache.get('/users'))).toBe('two');
	});

	test('tags attached in a tenant are also reached by a flush outside any tenant', async () => {
		const { store } = scoped();

		await asTenant(1, async () => {
			await store.set('/report', 'r1');
			await store.attachTags('/report', ['reports']);
		});

		expect(await store.flushTags(['reports'])).toBe(1);
		expect(await asTenant(1, () => store.get('/report'))).toBeUndefined();
	});

	test('attached tags are scoped to the tenant that attached them', async () => {
		const { store } = scoped();

		await asTenant(1, async () => {
			await store.set('/report', 'r1');
			await store.attachTags('/report', ['reports']);
		});
		await asTenant(2, async () => {
			await store.set('/report', 'r2');
			await store.attachTags('/report', ['reports']);
		});

		expect(await asTenant(2, () => store.flushTags(['reports']))).toBe(1);
		expect(await asTenant(1, () => store.get('/report'))).toBe('r1');
		expect(await asTenant(2, () => store.get('/report'))).toBeUndefined();
	});

	test('invalidates keys and prefixes only within the current tenant', async () => {
		const { store } = scoped();

		for (const id of [1, 2]) {
			await asTenant(id, async () => {
				await store.set('/orgs', id);
				await store.set('/orgs?page=2', id);
				await store.set('/users', id);
			});
		}

		expect(await asTenant(1, () => store.invalidateByPrefix('/orgs'))).toBe(2);
		expect(await asTenant(1, () => store.invalidate('/users'))).toBe(true);

		for (const key of ['/orgs', '/orgs?page=2', '/users']) {
			expect(await asTenant(1, () => store.get(key))).toBeUndefined();
			expect(await asTenant(2, () => store.get(key))).toBe(2);
		}
	});

	test('a tenant clear removes only its own partition; a global clear removes everything', async () => {
		const { store } = scoped();

		await asTenant(1, () => store.set('a', 1));
		await asTenant(1, () => store.getOrSet('b', async () => 1));
		await asTenant(2, () => store.set('a', 2));
		await store.set('a', 'global');

		await asTenant(1, () => store.clear());

		expect(await asTenant(1, () => store.get('a'))).toBeUndefined();
		expect(await asTenant(1, () => store.get('b'))).toBeUndefined();
		expect(await asTenant(2, () => store.get('a'))).toBe(2);
		expect(await store.get('a')).toBe('global');

		await store.clear();

		expect(await asTenant(2, () => store.get('a'))).toBeUndefined();
		expect(await store.size()).toBe(0);
	});

	test('reports the size of the whole underlying store', async () => {
		const { store } = scoped();

		await asTenant(1, () => store.set('a', 1));
		await asTenant(2, () => store.set('a', 2));

		expect(await asTenant(1, () => store.size())).toBe(2);
	});
});

describe('ScopedCacheStore tag capacity', () => {
	const limited = () =>
		new ScopedCacheStore(arrayStore(), resolveTenantCacheScope, { maxStoreTags: 32 });

	const tags = (count: number) => Array.from({ length: count }, (_, index) => `tag-${index}`);

	const message =
		'Tenant-scoped cache entries support at most 15 tags on this store (each tag is kept per tenant and across tenants); received 16.';

	test('accepts up to the application tag limit inside a tenant', async () => {
		const store = limited();

		await asTenant(1, () => store.set('/at-limit', 'ok', null, tags(15)));

		expect(await asTenant(1, () => store.get('/at-limit'))).toBe('ok');
	});

	test('rejects writes over the limit with an actionable message before loading', async () => {
		const store = limited();

		let loads = 0;

		await expect(asTenant(1, () => store.set('/over', 'x', null, tags(16)))).rejects.toThrow(
			message,
		);
		await expect(
			asTenant(1, () =>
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
		await expect(asTenant(1, () => store.attachTags('/over', tags(16)))).rejects.toThrow(message);
		expect(loads).toBe(0);
	});

	test('counts distinct tags only', async () => {
		const store = limited();

		await asTenant(1, () => store.set('/dupes', 'ok', null, [...tags(15), ...tags(15)]));

		expect(await asTenant(1, () => store.get('/dupes'))).toBe('ok');
	});

	test('applies no limit outside a tenant or when the store has none', async () => {
		const store = limited();

		await store.set('/global', 'ok', null, tags(20));
		await store.attachTags('/global', ['extra']);
		expect(await store.flushTags(['extra'])).toBe(1);
		await asTenant(1, () =>
			new ScopedCacheStore(arrayStore(), resolveTenantCacheScope).set(
				'/unlimited',
				'ok',
				null,
				tags(20),
			),
		);
	});
});

describe('createCacheStore tenant scoping', () => {
	const options = { driver: 'array' as const, ttlMs: 60_000, maxEntries: 10 };

	test('partitions by tenant by default', async () => {
		const store = createCacheStore(options);

		expect(store).toBeInstanceOf(ScopedCacheStore);

		await asTenant(1, () => store.set('k', 'one'));

		expect(await asTenant(2, () => store.get('k'))).toBeUndefined();
		expect(await asTenant(1, () => store.get('k'))).toBe('one');
	});

	test('tenantScoped: false shares one cache across tenants', async () => {
		const store = createCacheStore({ ...options, tenantScoped: false });

		expect(store).not.toBeInstanceOf(ScopedCacheStore);

		await asTenant(1, () => store.set('k', 'one'));

		expect(await asTenant(2, () => store.get('k'))).toBe('one');
	});

	test('rejects a non-boolean tenantScoped option', () => {
		expect(() =>
			createCacheStore({ ...options, tenantScoped: 'no' as unknown as boolean }),
		).toThrow('Cache tenantScoped must be a boolean.');
	});
});

describe('InvalidateCacheTagsJob tenant scope', () => {
	const seed = async (cache: CacheRepository) => {
		await asTenant(1, () => cache.tags('orgs').remember('/orgs', async () => 'one'));
		await asTenant(2, () => cache.tags('orgs').remember('/orgs', async () => 'two'));
		await cache.tags('orgs').remember('/orgs', async () => 'global');
	};

	test('flushes the partition recorded in the payload without ambient tenant context', async () => {
		const cache = new CacheRepository(
			createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 10 }),
		);

		await seed(cache);
		await new InvalidateCacheTagsJob(cache).handle({ tags: ['orgs'], scope: 'tenant:1' });

		expect(await asTenant(1, () => cache.get('/orgs'))).toBeUndefined();
		expect(await asTenant(2, () => cache.get('/orgs'))).toBe('two');
		expect(await cache.get('/orgs')).toBe('global');
	});

	test('a null scope (a write outside any tenant) flushes the tags in every partition', async () => {
		const cache = new CacheRepository(
			createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 10 }),
		);

		await seed(cache);
		await new InvalidateCacheTagsJob(cache).handle({ tags: ['orgs'], scope: null });

		expect(await cache.get('/orgs')).toBeUndefined();
		expect(await asTenant(1, () => cache.get('/orgs'))).toBeUndefined();
		expect(await asTenant(2, () => cache.get('/orgs'))).toBeUndefined();
	});

	test('payloads queued before scoping flush wherever the job runs', async () => {
		const cache = new CacheRepository(
			createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 10 }),
		);

		await seed(cache);
		await asTenant(2, () => new InvalidateCacheTagsJob(cache).handle({ tags: ['orgs'] }));

		expect(await asTenant(2, () => cache.get('/orgs'))).toBeUndefined();
		expect(await asTenant(1, () => cache.get('/orgs'))).toBe('one');
	});

	test('rejects a forged scope', async () => {
		const cache = new CacheRepository(
			createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 10 }),
		);

		await expect(
			new InvalidateCacheTagsJob(cache).handle({ tags: ['orgs'], scope: 'tenant:1:tag:x' }),
		).rejects.toThrow('Invalid tenant cache scope.');
	});
});

const redisUrl = process.env.REDIS_URL?.trim() ?? '';

(redisUrl ? describe : describe.skip)('tenant-scoped redis cache', () => {
	test('isolates tenants and clears one partition on a shared redis store', async () => {
		const store = createCacheStore({
			driver: 'redis',
			ttlMs: 60_000,
			maxEntries: 100,
			redisUrl,
			namespace: `tenant-scope-${crypto.randomUUID()}:cache:v3:`,
		});

		const cache = new CacheRepository(store);

		try {
			await asTenant(1, () => cache.tags('orgs').remember('/orgs', async () => 'one'));
			await asTenant(2, () => cache.tags('orgs').remember('/orgs', async () => 'two'));

			expect(await asTenant(1, () => cache.get('/orgs'))).toBe('one');

			await asTenant(1, () => cache.tags('orgs').flush());

			expect(await asTenant(1, () => cache.get('/orgs'))).toBeUndefined();
			expect(await asTenant(2, () => cache.get('/orgs'))).toBe('two');

			await asTenant(2, () => cache.tags('orgs').remember('/orgs', async () => 'two again'));
			await asTenant(3, () => cache.tags('orgs').remember('/orgs', async () => 'three'));
			await cache.tags('orgs').flush();

			expect(await asTenant(2, () => cache.get('/orgs'))).toBeUndefined();
			expect(await asTenant(3, () => cache.get('/orgs'))).toBeUndefined();

			await expect(
				asTenant(2, () =>
					store.set(
						'/many',
						'x',
						null,
						Array.from({ length: 16 }, (_, index) => `t${index}`),
					),
				),
			).rejects.toThrow('Tenant-scoped cache entries support at most 15 tags');

			await asTenant(2, () => store.set('/other', 'x'));
			await asTenant(2, () => store.clear());

			expect(await asTenant(2, () => cache.get('/orgs'))).toBeUndefined();
			expect(await asTenant(2, () => cache.get('/other'))).toBeUndefined();
		} finally {
			await store.clear();
			await store.close?.();
		}
	});
});

/** Global names that spell another partition's physical key or tag must stay global. */
async function assertNoGlobalTenantCollision(store: CacheStore): Promise<void> {
	await store.set('tenant:5:report', 'global');
	await asTenant(5, () => store.set('report', 'tenant five'));

	expect(await store.get('tenant:5:report')).toBe('global');
	expect(await asTenant(5, () => store.get('report'))).toBe('tenant five');

	// Global key and prefix invalidations stay in the application-wide cache.
	await asTenant(5, () => store.set('report?page=2', 'tenant page two'));
	expect(await store.invalidateByPrefix('tenant:5:report')).toBe(1);
	expect(await store.invalidate('tenant:5:report?page=2')).toBe(false);
	expect(await asTenant(5, () => store.get('report'))).toBe('tenant five');
	expect(await asTenant(5, () => store.get('report?page=2'))).toBe('tenant page two');

	// Global tags that spell a tenant tag, the cross-partition alias or the membership tag.
	await asTenant(5, () => store.set('tagged', 'tenant tagged', null, ['orders']));
	for (const tag of ['tenant:5:tag:orders', 'scope:*:tag:orders', 'tenant:5:all']) {
		expect(await store.flushTags([tag])).toBe(0);
	}

	expect(await asTenant(5, () => store.get('tagged'))).toBe('tenant tagged');

	await store.set('global-tagged', 'global tagged', null, ['tenant:5:all']);
	await asTenant(5, () => store.clear());

	expect(await store.get('global-tagged')).toBe('global tagged');
}

describe('global and tenant cache names never collide', () => {
	test('array store', async () => {
		await assertNoGlobalTenantCollision(
			new ScopedCacheStore(arrayStore(), resolveTenantCacheScope),
		);
	});

	(redisUrl ? test : test.skip)('redis store', async () => {
		const store = createCacheStore({
			driver: 'redis',
			ttlMs: 60_000,
			maxEntries: 100,
			redisUrl,
			namespace: `tenant-collision-${crypto.randomUUID()}:cache:v4:`,
		});

		try {
			await assertNoGlobalTenantCollision(store);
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
