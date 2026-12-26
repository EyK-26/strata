import { describe, expect, test } from 'bun:test';

import type { AppModule } from '#bootstrap/contracts';
import {
	createModelCacheInvalidationEffects,
	createModelCacheInvalidationListener,
} from '#bootstrap/listeners/invalidateCacheOnModelWrite';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import { SimpleCacheStore } from '#core/cache/simpleCacheStore';
import type { CacheLike } from '#core/contracts/cache';
import { createDeferredServices, createServiceToken } from '#core/contracts/token';
import { defineModel, Model } from '#core/database/model';
import { defineTable } from '#core/database/table';
import type { QueueDispatcher } from '#core/queue/index';

describe('model cache invalidation tag guards', () => {
	test('writes with no cache tags declare no listener; delete-only extras still invalidate', () => {
		class Entity extends Model<{ id: number }, 'id'> {}

		const definition = defineModel({
			name: 'AuditEntry',
			table: defineTable<{ id: number }, 'id'>({
				name: 'audit_entry',
				primaryKey: 'id',
				columns: ['id'],
			}),
			dependencies: [],
			attributes: {},
			construct: (state, binding) => new Entity(state, binding),
		});

		const modules: AppModule[] = [
			{
				name: 'audit',
				tableName: 'audit_entry',
				cacheTags: [],
				cacheDeleteExtraTags: ['audit-summary'],
			},
		];

		const declarations = createModelCacheInvalidationEffects(
			modules,
			{
				cache: createServiceToken<CacheLike>('guard-cache'),
				queue: createServiceToken<QueueDispatcher>('guard-queue'),
			},
			[definition],
		);

		expect(
			declarations.modelEffects.flatMap((value) => value.effects.map((item) => item.action)),
		).toEqual(['deleted', 'force-deleted']);
		expect(declarations.services).toHaveLength(2);
	});

	test('durable listener rejects malformed payloads before touching the cache', async () => {
		const cache = new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20)));

		await cache.tags('orders').put('orders:list', 'cached', 60_000);
		const listener = createModelCacheInvalidationListener(cache);

		const signal = new AbortController().signal;

		const services = createDeferredServices('unused').services;

		const event = (version: number, payload: unknown) => ({
			id: 'evt-1',
			name: listener.event,
			version,
			tenantId: null,
			payload,
		});

		for (const invalid of [
			event(2, { tags: ['orders'] }),
			event(1, null),
			event(1, { tags: 'orders' }),
			event(1, { tags: [] }),
			event(1, { tags: Array.from({ length: 129 }, (_, index) => `tag-${index}`) }),
			event(1, { tags: [''] }),
			event(1, { tags: ['x'.repeat(257)] }),
			event(1, { tags: [42] }),
		]) {
			await expect(
				listener.handle(invalid, { signal, database: {} as never, services }),
			).rejects.toThrow(new Error('Invalid durable cache invalidation payload.'));
		}

		expect(await cache.get('orders:list')).toBe('cached');
		await listener.handle(event(1, { tags: ['orders'] }), {
			signal,
			database: {} as never,
			services,
		});
		expect(await cache.get('orders:list')).toBeUndefined();
	});
});
