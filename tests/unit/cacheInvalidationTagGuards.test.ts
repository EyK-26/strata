import { describe, expect, test } from 'bun:test';

import type { AppModule } from '#bootstrap/contracts';
import { createModelCacheInvalidationEffects } from '#bootstrap/listeners/invalidateCacheOnModelWrite';
import type { CacheLike } from '#core/contracts/cache';
import { createServiceToken } from '#core/contracts/token';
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
});
