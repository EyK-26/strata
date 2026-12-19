import { resolveTenantCacheScope } from '@getstrata/core/cache/tenantCacheScope';
import type { CacheLike } from '@getstrata/core/cache/tokens';
import { service, type ServiceDeclaration } from '@getstrata/core/contracts/services';
import { createServiceToken, type ServiceToken } from '@getstrata/core/contracts/token';
import type { BaseRepository } from '@getstrata/core/database/baseRepository';
import {
	type AfterCommitRepositoryRegistration,
	type AfterCommitRepositoryScheduler,
	type AnyModelDefinition,
	type AnyRepositoryDefinition,
	type ForceDeletedRow,
	type RepositoryDefinition,
	repositoryEffects,
	type RepositoryEffectsDeclaration,
	type TypedRepositoryEffect,
} from '@getstrata/core/database/definitions';
import { type AnyModelClass, modelEffects, modelTable } from '@getstrata/core/database/model';
import type { DurableListener } from '@getstrata/core/events/outbox';
import { InvalidateCacheTagsJob } from '@getstrata/core/jobs/invalidateCacheTagsJob';
import { appLogger } from '@getstrata/core/logging/logger';
import { transportErrorCodes } from '@getstrata/core/mail/mailer';
import type { QueueDispatcher } from '@getstrata/core/queue';

import { cacheTagsForModelWrite } from '../cache/modelCacheTags';
import type { AppModule } from '../contracts';
import type { ListenerDeclarations } from '../discoverListeners';

const ACTIONS = ['created', 'updated', 'deleted', 'restored', 'force-deleted'] as const;

const CACHE_EVENT = 'strata.cache.invalidate-tags';

/** Immutable effect graph; declared dependencies prepare before database pool effects. */
export function createModelCacheInvalidationEffects<
	C extends CacheLike,
	Q extends QueueDispatcher = QueueDispatcher,
>(
	repositories: readonly AnyRepositoryDefinition[],
	modules: readonly AppModule[],
	tokens: { readonly cache: ServiceToken<C>; readonly queue: ServiceToken<Q> },
	models: readonly (AnyModelDefinition | AnyModelClass)[] = [],
	delivery: 'inline' | 'queued' = 'queued',
): ListenerDeclarations {
	const services: ServiceDeclaration[] = [];

	const effects: RepositoryEffectsDeclaration[] = [];

	// The transaction journal promotes only successful savepoints and separates batches
	// at ordinary commit callbacks, which may refill the cache between invalidations.
	const batchKey = Object.freeze({});

	const pending = new WeakMap<object, Map<string | null, Set<string>>>();

	const classes = models.filter((model): model is AnyModelClass => typeof model === 'function');

	// Composition erases row types only; helper still validates the original definition identity.
	type Erased = RepositoryDefinition<object, never, BaseRepository<object, never>>;

	type EffectTarget = {
		readonly table: () => { readonly name: string };
		readonly declare: (
			effect: TypedRepositoryEffect<object, never>,
		) => RepositoryEffectsDeclaration;
	};

	const targets: EffectTarget[] = [
		...repositories.map((repository) => ({
			table: () => repository.table,
			declare: (effect: TypedRepositoryEffect<object, never>) =>
				repositoryEffects(repository as Erased, [effect]),
		})),
		...classes.map((model) => ({
			table: () => modelTable(model),
			declare: (effect: TypedRepositoryEffect<object, never>) => modelEffects(model, [effect]),
		})),
	];

	for (const target of targets) {
		const table = target.table();

		for (const action of ACTIONS) {
			const tags = Object.freeze(cacheTagsForModelWrite(table.name, action, modules));

			if (!tags.length) {
				continue;
			}

			const name = `cache.${table.name}.${action}`;

			const invalidate = (cache: C, queue: Q) => ({
				register(_row: Readonly<object>, schedule: AfterCommitRepositoryScheduler) {
					const scope = resolveTenantCacheScope();

					let collected: Map<string | null, Set<string>>;

					let identity: object;

					return schedule(
						async () => {
							try {
								const errors: unknown[] = [];

								for (const [scope, tags] of collected) {
									try {
										const job = new InvalidateCacheTagsJob(cache);

										const payload = { tags: [...tags], scope };

										if (delivery === 'queued') {
											await queue.dispatch(job, payload);
											continue;
										}

										try {
											await job.handle(payload);
										} catch (inlineError) {
											// Invalidation is idempotent. Only that operation may be repeated,
											// never the original database write or arbitrary queue commands.
											appLogger.warn('Cache invalidation needs recovery', {
												codes: transportErrorCodes(inlineError),
											});
											try {
												await queue.dispatch(job, payload);
											} catch (dispatchError) {
												throw new AggregateError(
													[inlineError, dispatchError],
													'Cache invalidation and recovery failed.',
												);
											}
										}
									} catch (error) {
										errors.push(error);
									}
								}

								if (errors.length === 1) {
									throw errors[0];
								}

								if (errors.length > 1) {
									throw new AggregateError(errors, 'Cache invalidation failed.');
								}
							} finally {
								pending.delete(identity);
							}
						},
						{
							key: batchKey,
							collect: (owner) => {
								identity = owner;
								collected = pending.get(owner) ?? new Map();
								pending.set(owner, collected);
								const batch = collected.get(scope) ?? new Set<string>();

								for (const tag of tags) {
									batch.add(tag);
								}

								collected.set(scope, batch);
							},
						},
					);
				},
			});

			const dependencies = [tokens.cache, tokens.queue] as const;

			let effect: TypedRepositoryEffect<object, never>;

			// Keep the action-specific row type, including the key-only force-deleted payload.
			if (action === 'force-deleted') {
				const listener =
					createServiceToken<AfterCommitRepositoryRegistration<ForceDeletedRow<object, never>>>(
						name,
					);

				services.push(
					service(listener, { lifetime: 'application', dependencies, create: invalidate }),
				);
				effect = { action, afterCommit: listener };
			} else {
				const listener = createServiceToken<AfterCommitRepositoryRegistration<object>>(name);

				services.push(
					service(listener, { lifetime: 'application', dependencies, create: invalidate }),
				);
				effect = { action, afterCommit: listener };
			}

			effects.push(target.declare(effect));
		}
	}

	return Object.freeze({
		services: Object.freeze(services),
		repositoryEffects: Object.freeze(effects),
	});
}

export function createModelCacheInvalidationListener(cache: CacheLike): DurableListener {
	return {
		name: 'strata.cache.invalidate-tags.v1',
		event: CACHE_EVENT,
		async handle(event, { signal }) {
			const payload = event.payload;

			const tags =
				typeof payload === 'object' && payload !== null && 'tags' in payload
					? payload.tags
					: undefined;

			if (
				event.version !== 1 ||
				!Array.isArray(tags) ||
				!tags.length ||
				tags.length > 128 ||
				!tags.every((tag) => typeof tag === 'string' && tag.length > 0 && tag.length <= 256)
			) {
				throw new Error('Invalid durable cache invalidation payload.');
			}

			signal.throwIfAborted();
			await new InvalidateCacheTagsJob(cache).handle({ tags });
			signal.throwIfAborted();
		},
	};
}
