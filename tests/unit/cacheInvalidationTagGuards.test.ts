import { describe, expect, test } from 'bun:test';

import type { AppModule } from '#bootstrap/contracts';
import { createModelCacheInvalidationEffects } from '#bootstrap/listeners/invalidateCacheOnModelWrite';
import type { CacheLike } from '#core/contracts/cache';
import { createServiceToken } from '#core/contracts/token';
import { defineModel, field } from '#core/database/modelAuthoring';
import type { QueueDispatcher } from '#core/queue/index';

describe('model cache invalidation tag guards', () => {
	test('writes with no cache tags declare no listener; delete-only extras still invalidate', () => {
		class Entity extends defineModel({ table: 'audit_entry', fields: { id: field.number() } }) {}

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
			[Entity],
		);

		expect(
			declarations.modelEffects.flatMap((value) => value.effects.map((item) => item.action)),
		).toEqual(['deleted', 'force-deleted']);
		expect(declarations.services).toHaveLength(2);
	});
});
