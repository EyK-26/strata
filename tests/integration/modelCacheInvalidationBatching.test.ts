import { expect, spyOn, test } from 'bun:test';

import { createModelCacheInvalidationEffects } from '#bootstrap/listeners/invalidateCacheOnModelWrite';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import { SimpleCacheStore } from '#core/cache/simpleCacheStore';
import { valueService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import { createDatabaseBindings } from '#core/database/bindings';
import { defineModel, field } from '#core/database/model';
import type { DatabaseSession } from '#core/database/session';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import {
	InvalidateCacheTagsJob,
	type InvalidateCacheTagsPayload,
} from '#core/jobs/invalidateCacheTagsJob';
import type { QueueDispatcher } from '#core/queue/index';
import { createApplication } from '#core/runtime/application';
import { runWithTenant } from '#core/tenant/tenantContext';

import {
	createIsolatedPostgres,
	isolatedConnection,
	isolatedPostgresProvider,
} from '../helpers/isolatedPostgres';

class Organization extends defineModel({
	table: 'organization',
	fields: { id: field.number(), name: field.string().nullable() },
}) {
	static $fillable = ['id', 'name'] as const;
}

class Report extends defineModel({
	table: 'report',
	fields: { id: field.number() },
}) {
	static $fillable = ['id'] as const;
}

/**
 * `invalidated` lists what each commit invalidated, `recovered` what was left to the queue. With a
 * `recoveryFailure` neither the cache nor the queue takes it.
 */
async function withInvalidation(
	work: (
		database: DatabaseSession,
		cache: CacheRepository,
		invalidated: InvalidateCacheTagsPayload[],
		recovered: InvalidateCacheTagsPayload[],
	) => Promise<void>,
	recoveryFailure?: Error,
	inlineFailures = recoveryFailure ? Number.POSITIVE_INFINITY : 0,
): Promise<void> {
	const invalidated: InvalidateCacheTagsPayload[] = [];

	const recovered: InvalidateCacheTagsPayload[] = [];

	const store = new SimpleCacheStore(new SimpleCache(60_000, 20));

	const flush = store.flushTags.bind(store);

	store.flushTags = async (tags) => {
		if (inlineFailures-- > 0) {
			throw Object.assign(new Error('Synthetic cache interruption'), {
				code: 'ERR_REDIS_CONNECTION_CLOSED',
			});
		}

		await flush(tags);
	};
	const cache = new CacheRepository(store);

	const handle = InvalidateCacheTagsJob.prototype.handle;

	const inline = spyOn(InvalidateCacheTagsJob.prototype, 'handle').mockImplementation(
		async function (this: InvalidateCacheTagsJob, payload, context) {
			invalidated.push(payload);
			await handle.call(this, payload, context);
		},
	);

	const queue = {
		dispatch: async (job: InvalidateCacheTagsJob, payload: InvalidateCacheTagsPayload) => {
			recovered.push(payload);

			if (recoveryFailure) {
				throw recoveryFailure;
			}

			await handle.call(job, payload);
		},
	} as unknown as QueueDispatcher;

	const tokens = {
		cache: createServiceToken<CacheRepository>('batch-cache'),
		queue: createServiceToken<QueueDispatcher>('batch-queue'),
	};

	const effects = createModelCacheInvalidationEffects(
		[
			{ name: 'organizations', tableName: 'organization', cacheTags: ['organizations'] },
			{ name: 'reports', tableName: 'report', cacheTags: ['reports'] },
		],
		tokens,
		[Organization, Report],
	);

	const isolated = await createIsolatedPostgres('cache_batch');

	const app = createApplication({
		providers: [isolatedPostgresProvider(isolated)],
		services: [
			valueService(tokens.cache, cache),
			valueService(tokens.queue, queue),
			...effects.services,
			...createDatabaseBindings({
				default: 'main',
				connections: { main: isolatedConnection(isolated) },
				models: [Organization, Report],
				modelEffects: effects.modelEffects,
			}),
		],
	});

	await app.start();
	try {
		await app.run(
			{ kind: 'command', actor: { kind: 'system', policy: 'fixture.cache-batch' } },
			async (scope) => {
				const database = scope.resolve(DATABASE_SESSION_TOKEN);

				await database.execute({
					text: 'CREATE TABLE organization (id INTEGER PRIMARY KEY, name TEXT)',
					params: [],
				});
				await database.execute({
					text: 'CREATE TABLE report (id INTEGER PRIMARY KEY)',
					params: [],
				});
				await work(database, cache, invalidated, recovered);
			},
		);
	} finally {
		inline.mockRestore();
		expect((await app.stop()).successful).toBe(true);
	}
}

test('one commit merges tags and later commits invalidate refilled values', async () => {
	await withInvalidation(async (database, cache, invalidated) => {
		await cache.tags('organizations').remember('organizations', async () => 'before');
		await cache.tags('reports').remember('reports', async () => 'before');
		await database.transaction(async (tx) => {
			await tx.model(Organization).create({ id: 1 });
			await tx.model(Organization).create({ id: 2 });
			await tx.model(Report).create({ id: 1 });
			expect(invalidated).toEqual([]);
			expect(await cache.get('organizations')).toBe('before');
		});
		expect(invalidated).toEqual([{ tags: ['organizations', 'reports'], scope: null }]);
		expect(await cache.get('organizations')).toBeUndefined();
		expect(await cache.get('reports')).toBeUndefined();

		await cache.tags('organizations').remember('organizations', async () => 'between');
		await database.transaction(async (tx) => {
			await tx.model(Organization).create({ id: 3 });
		});
		expect(invalidated).toHaveLength(2);
		expect(await cache.get('organizations')).toBeUndefined();

		await cache.tags('organizations').remember('organizations', async () => 'standalone');
		await database.model(Organization).create({ id: 4 });
		expect(invalidated).toHaveLength(3);
		expect(await cache.get('organizations')).toBeUndefined();
	});
});

test('rolled-back transactions and savepoints discard their pending invalidations', async () => {
	await withInvalidation(async (database, cache, invalidated) => {
		await cache.tags('reports').remember('reports', async () => 'retained');
		await expect(
			database.transaction(async (tx) => {
				await tx.model(Report).create({ id: 1 });
				throw new Error('rollback');
			}),
		).rejects.toThrow('rollback');
		expect(invalidated).toEqual([]);
		await database.transaction(async (tx) => {
			await tx.model(Organization).create({ id: 1 });
			await expect(
				tx.transaction(async (child) => {
					await child.model(Report).create({ id: 2 });
					throw new Error('savepoint rollback');
				}),
			).rejects.toThrow('savepoint rollback');
			await tx.model(Organization).create({ id: 2 });
		});
		expect(invalidated).toEqual([{ tags: ['organizations'], scope: null }]);
		expect(await cache.get('reports')).toBe('retained');
	});
});

test('a shared transaction keeps tenant partitions separate', async () => {
	await withInvalidation(async (database, _cache, invalidated) => {
		await database.transaction(async (tx) => {
			await runWithTenant({ id: 5, slug: 'five' }, async () => {
				await tx.model(Organization).create({ id: 1 });
				await tx.model(Report).create({ id: 1 });
			});
			await runWithTenant({ id: 6, slug: 'six' }, async () => {
				await tx.model(Organization).create({ id: 2 });
			});
			expect(invalidated).toEqual([]);
		});
		expect(invalidated).toEqual([
			{ tags: ['organizations', 'reports'], scope: 'tenant:5' },
			{ tags: ['organizations'], scope: 'tenant:6' },
		]);
	});
});

test('invalidation failures propagate after commit and preserve committed rows', async () => {
	const failure = new Error('invalidation unavailable');

	await withInvalidation(async (database, _cache, invalidated) => {
		await expect(
			database.transaction(async (tx) => {
				await tx.model(Organization).create({ id: 1 });
				await tx.model(Organization).create({ id: 2 });
			}),
		).rejects.toMatchObject({
			code: 'DATABASE_POST_COMMIT_FAILED',
			data: 'committed',
			cause: { errors: [expect.any(Error), failure] },
		});
		expect(invalidated).toEqual([{ tags: ['organizations'], scope: null }]);
		expect(
			await database.execute({
				text: 'SELECT id FROM organization ORDER BY id',
				params: [],
			}),
		).toEqual([{ id: 1 }, { id: 2 }]);
	}, failure);
});

test('a cache-refilling commit callback separates invalidation batches', async () => {
	await withInvalidation(async (database, cache, invalidated) => {
		await cache.tags('organizations').remember('organizations', async () => 'before');
		await database.transaction(async (tx) => {
			await tx.model(Organization).create({ id: 1 });
			tx.afterCommit(async () => {
				expect(invalidated).toEqual([{ tags: ['organizations'], scope: null }]);
				expect(await cache.get('organizations')).toBeUndefined();
				await cache.tags('organizations').remember('organizations', async () => 'refilled');
			});
			await tx.model(Organization).create({ id: 2 });
		});
		expect(invalidated).toEqual([
			{ tags: ['organizations'], scope: null },
			{ tags: ['organizations'], scope: null },
		]);
		expect(await cache.get('organizations')).toBeUndefined();
	});
});

test('successful nested savepoints join adjacent invalidations at the root commit', async () => {
	await withInvalidation(async (database, _cache, invalidated) => {
		await database.transaction(async (tx) => {
			await tx.transaction(async (child) => {
				await child.model(Organization).create({ id: 1 });
				await child.transaction(async (grandchild) => {
					await grandchild.model(Report).create({ id: 1 });
				});
			});
			await tx.model(Organization).create({ id: 2 });
			expect(invalidated).toEqual([]);
		});
		expect(invalidated).toEqual([{ tags: ['organizations', 'reports'], scope: null }]);
	});
});

test('a failed partition recovery does not abandon other committed invalidations', async () => {
	const failure = new Error('invalidation unavailable');

	await withInvalidation(async (database, _cache, invalidated) => {
		await expect(
			database.transaction(async (tx) => {
				await runWithTenant({ id: 5, slug: 'five' }, () =>
					tx.model(Organization).create({ id: 1 }),
				);
				await runWithTenant({ id: 6, slug: 'six' }, () => tx.model(Report).create({ id: 1 }));
			}),
		).rejects.toMatchObject({
			code: 'DATABASE_POST_COMMIT_FAILED',
			cause: {
				errors: [
					expect.objectContaining({ errors: [expect.any(Error), failure] }),
					expect.objectContaining({ errors: [expect.any(Error), failure] }),
				],
			},
		});
		expect(invalidated).toEqual([
			{ tags: ['organizations'], scope: 'tenant:5' },
			{ tags: ['reports'], scope: 'tenant:6' },
		]);
	}, failure);
});

test('commit batches collect adjacent matching entries and snapshot metadata', async () => {
	await withInvalidation(async (database) => {
		const key = Object.freeze({});

		const otherKey = Object.freeze({});

		const order: string[] = [];

		const identities: object[] = [];

		await database.transaction(async (tx) => {
			const batch = {
				key,
				collect: (identity: object) => {
					identities.push(identity);
					order.push('collect:first');
				},
			};

			tx.afterCommit(() => {
				order.push('flush:first');
			}, batch);
			batch.key = otherKey;
			batch.collect = () => {
				throw new Error('Metadata was not captured');
			};
			tx.afterCommit(
				() => {
					throw new Error('Duplicate flush');
				},
				{
					key,
					collect: (identity) => {
						identities.push(identity);
						order.push('collect:second');
					},
				},
			);
			tx.afterCommit(() => {
				order.push('barrier');
			});
			tx.afterCommit(
				() => {
					order.push('flush:third');
				},
				{
					key,
					collect: (identity) => {
						identities.push(identity);
						order.push('collect:third');
					},
				},
			);
			tx.afterCommit(
				() => {
					order.push('flush:other');
				},
				{
					key: otherKey,
					collect: () => {
						order.push('collect:other');
					},
				},
			);
		});
		expect(order).toEqual([
			'collect:first',
			'collect:second',
			'flush:first',
			'barrier',
			'collect:third',
			'flush:third',
			'collect:other',
			'flush:other',
		]);
		expect(identities[0]).toBe(identities[1]);
		expect(identities[2]).not.toBe(identities[0]);
	});
});

test('invalid batch metadata is rejected before registration', async () => {
	await withInvalidation(async (database) => {
		await database.transaction(async (tx) => {
			for (const batch of [
				null,
				{ key: 1, collect: () => {} },
				{ key: null, collect: () => {} },
				{ key: {}, collect: 1 },
			]) {
				expect(() => tx.afterCommit(() => {}, batch as never)).toThrow(
					'Invalid after-commit batch.',
				);
			}
		});
	});
});

test('collector failures retain the committed outcome and original cause', async () => {
	await withInvalidation(async (database) => {
		const failure = new Error('collection failed');

		let flushed = false;

		await expect(
			database.transaction(async (tx) => {
				await tx.execute({ text: 'INSERT INTO organization VALUES (1)', params: [] });
				tx.afterCommit(
					() => {
						flushed = true;
					},
					{
						key: {},
						collect: () => {
							throw failure;
						},
					},
				);
			}),
		).rejects.toMatchObject({
			code: 'DATABASE_POST_COMMIT_FAILED',
			data: 'committed',
			cause: failure,
		});
		expect(flushed).toBe(false);
		expect(await database.execute({ text: 'SELECT id FROM organization', params: [] })).toEqual([
			{ id: 1 },
		]);
	});
});

test('cache effects declare post-commit work without requiring transactional preflight', () => {
	const effects = createModelCacheInvalidationEffects(
		[],
		{
			cache: createServiceToken<CacheRepository>('postcommit-cache'),
			queue: createServiceToken<QueueDispatcher>('postcommit-queue'),
		},
		[Organization],
	);

	expect(effects.modelEffects.flatMap((declaration) => declaration.effects)).toHaveLength(5);
	for (const declaration of effects.modelEffects) {
		for (const effect of declaration.effects) {
			expect(effect.afterCommit).toBeDefined();
			expect(effect.transactional).toBeUndefined();
		}
	}
});

test('standalone cache invalidation awaits recovery and preserves its failure after the write', async () => {
	const failure = new Error('standalone invalidation unavailable');

	await withInvalidation(async (database, _cache, invalidated) => {
		await expect(database.model(Organization).create({ id: 1 })).rejects.toMatchObject({
			errors: [expect.any(Error), failure],
		});
		expect(invalidated).toEqual([{ tags: ['organizations'], scope: null }]);
		expect(await database.execute({ text: 'SELECT id FROM organization', params: [] })).toEqual([
			{ id: 1 },
		]);
	}, failure);
});

test('inline invalidation recovers once through the queue and later commits do not depend on a worker', async () => {
	await withInvalidation(
		async (database, cache, invalidated, recovered) => {
			for (const id of [1, 2]) {
				await cache.tags('organizations').put('list', 'old');
				await database.transaction(async (tx) => {
					await tx.model(Organization).create({ id });
					expect(await cache.get('list')).toBe('old');
				});
				expect(await cache.get('list')).toBeUndefined();
				expect(recovered).toEqual([{ tags: ['organizations'], scope: null }]);
			}

			expect(invalidated).toHaveLength(2);
		},
		undefined,
		1,
	);
});

test('bulk cache effects follow changed rows, commit, savepoints and the actual tenant partition', async () => {
	await withInvalidation(async (database, cache, invalidated) => {
		const organizations = database.model(Organization);

		await cache.tags('organizations').remember('list', async () => 'empty');
		expect(await organizations.insertMany([])).toBe(0);
		expect(invalidated).toEqual([]);
		expect(await organizations.insertMany([{ id: 1 }, { id: 2 }])).toBe(2);
		expect(invalidated).toEqual([{ tags: ['organizations'], scope: null }]);
		expect(await cache.get('list')).toBeUndefined();
		invalidated.length = 0;
		await cache.tags('organizations').remember('list', async () => 'original');
		await expect(organizations.insertMany([{ id: 3 }, { id: 1 }])).rejects.toThrow();
		expect(await organizations.where({ id: 9 }).update({ name: 'no match' })).toBe(0);
		expect(await organizations.where({ id: 9 }).delete()).toBe(0);
		expect(invalidated).toEqual([]);
		await expect(
			database.transaction(async (tx) => {
				expect(await tx.model(Organization).where({ id: 1 }).delete()).toBe(1);
				throw new Error('cancel bulk');
			}),
		).rejects.toThrow('cancel bulk');
		expect(invalidated).toEqual([]);
		await database.transaction(async (tx) => {
			await expect(
				tx.transaction(async (child) => {
					await child.model(Report).insertMany([{ id: 1 }]);
					throw new Error('cancel savepoint');
				}),
			).rejects.toThrow('cancel savepoint');
			expect(await tx.model(Organization).where({ id: 1 }).update({ name: 'changed' })).toBe(1);
			expect(await tx.model(Organization).where({ id: 2 }).delete()).toBe(1);
			expect(invalidated).toEqual([]);
			expect(await cache.get('list')).toBe('original');
		});
		expect(invalidated).toEqual([{ tags: ['organizations'], scope: null }]);
		expect(await cache.get('list')).toBeUndefined();
		expect((await organizations.findOrFail(1)).get('name')).toBe('changed');
		expect(await organizations.count()).toBe(1);
		await runWithTenant({ id: 5, slug: 'five' }, async () => {
			await database.transaction(async (tx) => {
				expect(await tx.model(Organization).where({ id: 1 }).delete()).toBe(1);
			});
		});
		expect(invalidated).toHaveLength(2);
		expect(invalidated[1]).toEqual({ tags: ['organizations'], scope: 'tenant:5' });
	});
});
