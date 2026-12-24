import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { ensureModulesLoaded } from '@getstrata/bootstrap/discoverModules';
import { createModelCacheInvalidationEffects } from '@getstrata/bootstrap/listeners/invalidateCacheOnModelWrite';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import { CACHE_TAGS } from '@getstrata/core/cache/tags';
import { valueService } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { defineModel, field, Model } from '@getstrata/core/database/model';
import { defineTable } from '@getstrata/core/database/table';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { InvalidateCacheTagsJob } from '@getstrata/core/jobs/invalidateCacheTagsJob';
import type { QueueDispatcher } from '@getstrata/core/queue';
import { createApplication } from '@getstrata/core/runtime/application';
import { runWithTenant } from '@getstrata/core/tenant/tenantContext';

import type { CacheLike } from '../../src/types/services';
import { inlineQueue } from '../helpers/inlineQueue';
import {
	createIsolatedPostgres,
	isolatedConnection,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
} from '../helpers/isolatedPostgres';

const FIXTURE_MODULES = join(import.meta.dir, '../fixtures/discover-modules');

const modules = await ensureModulesLoaded({ directory: FIXTURE_MODULES });

describe('createModelCacheInvalidationEffects', () => {
	test('registers organization write listeners', () => {
		class Entity extends Model<{ id: number }, 'id'> {}

		const definition = defineModel({
			name: 'Organization',
			table: defineTable<{ id: number }, 'id'>({
				name: 'organization',
				primaryKey: 'id',
				columns: ['id'],
			}),
			dependencies: [],
			attributes: {},
			construct: (state, binding) => new Entity(state, binding),
		});

		const declarations = createModelCacheInvalidationEffects(
			modules,
			{
				cache: createServiceToken<CacheLike>('cache'),
				queue: createServiceToken<QueueDispatcher>('queue'),
			},
			[definition],
		);

		const events = declarations.modelEffects.flatMap((value) =>
			value.effects.map((effect) => `${definition.table.name}.${effect.action}`),
		);

		expect(events).toContain('organization.created');
		expect(events).toContain('organization.updated');
		expect(Object.isFrozen(declarations.modelEffects)).toBe(true);
	});

	test('class-only models retain write invalidation without a repository declaration', () => {
		class Organization extends defineModel({
			table: 'organization',
			fields: { id: field.number() },
		}) {}

		const declarations = createModelCacheInvalidationEffects(
			modules,
			{
				cache: createServiceToken<CacheLike>('class-cache'),
				queue: createServiceToken<QueueDispatcher>('class-queue'),
			},
			[Organization],
		);

		expect(declarations.modelEffects.length).toBeGreaterThan(0);
		expect(declarations.modelEffects.every((effect) => effect.definition === Organization)).toBe(
			true,
		);
		expect(
			declarations.modelEffects.flatMap((effect) => effect.effects.map((item) => item.action)),
		).toEqual(['created', 'updated', 'deleted', 'restored', 'force-deleted']);
	});

	test('class model writes invalidate cached rows only after commit', async () => {
		class Organization extends defineModel({
			table: 'organization',
			fields: { id: field.number() },
		}) {
			static $fillable = ['id'] as const;
		}

		const cache = new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20)));

		const tokens = {
			cache: createServiceToken<CacheLike>('owned-cache'),
			queue: createServiceToken<QueueDispatcher>('owned-queue'),
		};

		const effects = createModelCacheInvalidationEffects(modules, tokens, [Organization]);

		const isolated = await createIsolatedPostgres('b4_invalidate');

		const app = createApplication({
			providers: [isolatedPostgresProvider(isolated)],
			services: [
				valueService(tokens.cache, cache),
				valueService(tokens.queue, inlineQueue()),
				...effects.services,
				...createDatabaseBindings({
					default: 'main',
					connections: { main: isolatedConnection(isolated) },
					models: [Organization],
					modelEffects: effects.modelEffects,
				}),
			],
		});

		await startIsolatedPostgresApplication(app, [isolated]);
		try {
			await app.run(
				{ kind: 'command', actor: { kind: 'system', policy: 'fixture.class-cache' } },
				async (scope) => {
					const database = scope.resolve(DATABASE_SESSION_TOKEN);

					await database.execute({
						text: 'CREATE TABLE organization (id INTEGER PRIMARY KEY)',
						params: [],
					});
					await cache.tags(CACHE_TAGS.organizations).remember('class-orgs', async () => []);
					await expect(
						database.transaction(async (tx) => {
							await tx.model(Organization).create({ id: 1 });
							throw new Error('rollback');
						}),
					).rejects.toThrow('rollback');
					expect(await cache.get('class-orgs')).toEqual([]);
					await database.transaction(async (tx) => {
						await tx.model(Organization).create({ id: 2 });
						expect(await cache.get('class-orgs')).toEqual([]);
					});
					expect(await cache.get('class-orgs')).toBeUndefined();
				},
			);
		} finally {
			expect((await app.stop()).successful).toBe(true);
		}
	});

	test('queued invalidation records the cache partition of the tenant that wrote', async () => {
		class Organization extends defineModel({
			table: 'organization',
			fields: { id: field.number() },
		}) {
			static $fillable = ['id'] as const;
		}

		const dispatched: unknown[] = [];

		const queue = {
			dispatch: async (_job: unknown, payload: unknown) => {
				dispatched.push(payload);
			},
		} as unknown as QueueDispatcher;

		const tokens = {
			cache: createServiceToken<CacheLike>('scoped-cache'),
			queue: createServiceToken<QueueDispatcher>('scoped-queue'),
		};

		const effects = createModelCacheInvalidationEffects(modules, tokens, [Organization]);

		const isolated = await createIsolatedPostgres('b4_invalidate');

		const app = createApplication({
			providers: [isolatedPostgresProvider(isolated)],
			services: [
				valueService(
					tokens.cache,
					new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
				),
				valueService(tokens.queue, queue),
				...effects.services,
				...createDatabaseBindings({
					default: 'main',
					connections: { main: isolatedConnection(isolated) },
					models: [Organization],
					modelEffects: effects.modelEffects,
				}),
			],
		});

		await startIsolatedPostgresApplication(app, [isolated]);
		try {
			await app.run(
				{ kind: 'command', actor: { kind: 'system', policy: 'fixture.scoped-cache' } },
				async (scope) => {
					const database = scope.resolve(DATABASE_SESSION_TOKEN);

					await database.execute({
						text: 'CREATE TABLE organization (id INTEGER PRIMARY KEY)',
						params: [],
					});
					await runWithTenant({ id: 5, slug: 'five' }, () =>
						database.transaction(async (tx) => {
							await tx.model(Organization).create({ id: 1 });
						}),
					);
					await database.transaction(async (tx) => {
						await tx.model(Organization).create({ id: 2 });
					});
				},
			);
		} finally {
			expect((await app.stop()).successful).toBe(true);
		}

		expect(dispatched).toEqual([
			{ tags: expect.any(Array), scope: 'tenant:5' },
			{ tags: expect.any(Array), scope: null },
		]);
	});

	test('InvalidateCacheTagsJob flushes tagged cache entries', async () => {
		const cache = new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20)));

		const job = new InvalidateCacheTagsJob(cache);

		await cache
			.tags(CACHE_TAGS.organizations)
			.remember('/organizations', async () => ({ data: [] }));

		expect(await cache.get('/organizations')).toBeDefined();

		await job.handle({ tags: [CACHE_TAGS.organizations], scope: null });

		expect(await cache.get('/organizations')).toBeUndefined();
	});
});
