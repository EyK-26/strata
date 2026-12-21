import { assertServicePayload } from '@getstrata/core/contracts/services';
import type { AnyServiceToken } from '@getstrata/core/contracts/token';
import { serviceTokenKey } from '@getstrata/core/contracts/token';
import type {
	AfterCommitRepositoryContext,
	AfterCommitRepositoryScheduler,
	AnyModelDefinition,
	AnyRepositoryDefinition,
	BoundModel,
	ModelBinding,
	ModelDefinition,
	ModelObserver,
	ModelState,
	RepositoryAction,
	RepositoryBinding,
	RepositoryDefinition,
	RepositoryEffectsDeclaration,
} from '@getstrata/core/database/definitions';
import {
	assertDefinition,
	assertRepositoryEffectsDeclaration,
} from '@getstrata/core/database/definitions';

import {
	attachBindingPorts,
	attachSessionIdentity,
	type BindingPorts,
	constructHydratedModel,
	createMutationPorts,
} from '#strata-orm-internal';
import {
	BaseRepository,
	createBoundModel,
	createClassModelDefinition,
	getModelBinding,
	getRepositoryBinding,
	isModelClass,
	Model,
} from '#strata-orm-runtime';

import type { ExecutionContext } from '../contracts/application';
import type { OwnedExecution } from '../contracts/executionOwnership';
import { createScopedPolicy } from '../tenant/scopedDatabasePolicy';

import type { RawPool } from './driverPorts';
import type {
	AnyModelClass,
	AuthoredModelClass,
	ClassModelInstance,
	ClassModelKey,
	ClassModelRow,
} from './modelAuthoring';
import type { DatabaseSession } from './session';
import type { TransactionSession } from './transactionSession';

type Row = Record<string, unknown>;

type Repo = BaseRepository<Row, string>;

type Entity = Model<Row, string>;

type RepoDef = RepositoryDefinition<Row, string, Repo>;

/** What a repository's transactional listeners receive, on the erased row shape. */
type TransactionalPublication = Readonly<{
	session: TransactionSession;
	definition: RepoDef;
	action: RepositoryAction;
	row: Readonly<Row>;
}>;

/** What the registry's after-commit wrapper receives before calling the declared listener. */
type AfterCommitPublication = Readonly<{
	row: Readonly<Row>;
	context: () => AfterCommitRepositoryContext;
	schedule: AfterCommitRepositoryScheduler;
}>;

/** Ordered async listeners per repository action; a dispatch awaits each in registration order. */
class ActionListeners<P> {
	readonly #listeners = new Map<RepositoryAction, ((payload: P) => Promise<void>)[]>();

	add(action: RepositoryAction, listener: (payload: P) => Promise<void>): void {
		const listeners = this.#listeners.get(action);

		if (listeners) {
			listeners.push(listener);
		} else {
			this.#listeners.set(action, [listener]);
		}
	}

	has(action: RepositoryAction): boolean {
		return this.#listeners.has(action);
	}

	async dispatch(action: RepositoryAction, payload: P): Promise<void> {
		for (const listener of this.#listeners.get(action) ?? []) {
			await listener(payload);
		}
	}
}

interface PreparedRepository {
	readonly definition: AnyRepositoryDefinition;
	readonly dependencies: readonly unknown[];
	readonly transactional: ActionListeners<TransactionalPublication>;
	readonly afterCommit: ActionListeners<AfterCommitPublication>;
}

interface PreparedModel {
	readonly definition: AnyModelDefinition;
	readonly dependencies: readonly unknown[];
	readonly observers: readonly ModelObserver<unknown>[];
}

interface PreparedRegistry {
	readonly app: object;
	readonly repositories: ReadonlyMap<AnyRepositoryDefinition, PreparedRepository>;
	readonly models: ReadonlyMap<AnyModelDefinition, PreparedModel>;
	readonly names: ReadonlyMap<string, AnyModelDefinition>;
	readonly classes: ReadonlyMap<AnyModelClass, AnyModelDefinition>;
}

interface RegistrySnapshot {
	readonly classes: ReadonlyMap<AnyModelClass, AnyModelDefinition>;
	readonly repositories: readonly AnyRepositoryDefinition[];
	readonly models: readonly AnyModelDefinition[];
	readonly dependencies: readonly AnyServiceToken[];
	readonly repositoryEffects: readonly RepositoryEffectsDeclaration[];
}

/** Model classes and immutable definitions expose their declared name as own data. */
function declarationName(value: object): string {
	const name = Object.getOwnPropertyDescriptor(value, 'name')?.value;

	return JSON.stringify(typeof name === 'string' && name ? name : '<anonymous>');
}

function definitionArray<T>(values: readonly T[]): readonly T[] {
	if (!Array.isArray(values)) {
		throw new TypeError('Database definitions must be arrays.');
	}

	const copied: T[] = [];

	for (let index = 0; index < values.length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(values, String(index));

		if (!descriptor || !('value' in descriptor)) {
			throw new TypeError('Definition array accessors and holes are unsupported.');
		}

		copied.push(descriptor.value);
	}

	return Object.freeze(copied);
}

/**
 * Calls a function stored on a definition with its leading arguments and resolved dependencies.
 * Definitions erase these functions' parameters to `never[]` (and their results to `unknown`)
 * because one registry holds every definition. The registry resolves exactly the definition's
 * own `dependencies` tokens, in order, which is the argument list the authored function declared;
 * callers that receive a model or repository still check the result at runtime, while dehydrate
 * hooks and query scopes are trusted to return the shape `defineModel` typed them with. This is
 * the one place the registry re-attaches a stored function's call signature.
 */
function invokeWithDependencies<V>(
	stored: (...args: never[]) => unknown,
	leading: readonly unknown[],
	dependencies: readonly unknown[],
): V {
	return (stored as (...args: unknown[]) => V)(...leading, ...dependencies);
}

function snapshotRegistry(
	repositories: readonly AnyRepositoryDefinition[] = [],
	models: readonly (AnyModelDefinition | AnyModelClass)[] = [],
	repositoryEffects: readonly RepositoryEffectsDeclaration[] = [],
): RegistrySnapshot {
	repositories = definitionArray(repositories);
	const classDefinitions = new Map<AnyModelClass, AnyModelDefinition>();

	const implicitRepositories: AnyRepositoryDefinition[] = [];

	const resolvedModels = definitionArray(models).map((model) => {
		if (!isModelClass(model)) {
			return model;
		}

		if (classDefinitions.has(model)) {
			throw new TypeError('Duplicate model class.');
		}

		const definition = createClassModelDefinition(model);

		classDefinitions.set(model, definition);
		implicitRepositories.push(definition.repository);

		return definition;
	});

	repositories = Object.freeze([...repositories, ...implicitRepositories]);
	repositoryEffects = definitionArray(repositoryEffects);
	const repos = new Set<AnyRepositoryDefinition>();

	const repoNames = new Set<string>();

	const names = new Set<string>();

	const definitions = new Set<AnyModelDefinition>();

	const dependencies: AnyServiceToken[] = [];

	const add = (token: AnyServiceToken) => {
		if (!dependencies.some((existing) => serviceTokenKey(existing) === serviceTokenKey(token))) {
			dependencies.push(token);
		}
	};

	for (const definition of repositories) {
		assertDefinition(definition, 'repository');

		if (repos.has(definition) || repoNames.has(definition.name)) {
			throw new TypeError('Duplicate repository definition.');
		}

		repos.add(definition);
		repoNames.add(definition.name);
		definition.dependencies.forEach(add);
		for (const effect of definition.effects) {
			if (effect.transactional) {
				add(effect.transactional);
			}

			if (effect.afterCommit) {
				add(effect.afterCommit);
			}
		}
	}

	for (const declaration of repositoryEffects) {
		assertRepositoryEffectsDeclaration(declaration);
		const effectRepository = isModelClass(declaration.definition)
			? classDefinitions.get(declaration.definition)?.repository
			: declaration.definition;

		assertDefinition(effectRepository, 'repository');

		if (!repos.has(effectRepository)) {
			throw new TypeError('Effect repository is not registered.');
		}

		for (const effect of declaration.effects) {
			if (effect.transactional) {
				add(effect.transactional);
			}

			if (effect.afterCommit) {
				add(effect.afterCommit);
			}
		}
	}

	for (const definition of resolvedModels) {
		assertDefinition(definition, 'model');

		if (definitions.has(definition) || !repos.has(definition.repository)) {
			throw new TypeError('Duplicate model or unregistered repository.');
		}

		definitions.add(definition);
		for (const name of [definition.name, ...definition.aliases]) {
			if (names.has(name)) {
				throw new TypeError(`Duplicate model alias "${name}".`);
			}

			names.add(name);
		}

		const columns = definition.repository.table.columns;

		for (const key of ['fillable', 'guarded'] as const) {
			const values = definition.attributes[key];

			if (Array.isArray(values) && values.some((value) => !columns.includes(value))) {
				throw new TypeError('Unknown model attribute column.');
			}
		}

		for (const key of Object.keys(definition.attributes.casts ?? {})) {
			if (!columns.includes(key)) {
				throw new TypeError('Unknown cast column.');
			}
		}

		definition.dependencies.forEach(add);
		definition.observers.forEach(add);
	}

	return Object.freeze({
		repositories: Object.freeze([...repositories]),
		models: Object.freeze(resolvedModels),
		classes: classDefinitions,
		dependencies: Object.freeze(dependencies),
		repositoryEffects,
	});
}

function prepareRegistry(
	snapshot: RegistrySnapshot,
	values: readonly unknown[],
	app: object,
): PreparedRegistry {
	const supplied = new Map(
		snapshot.dependencies.map((token, index) => [serviceTokenKey(token), values[index]]),
	);

	const resolve = (token: AnyServiceToken) => supplied.get(serviceTokenKey(token));

	const repositories = new Map<AnyRepositoryDefinition, PreparedRepository>();

	for (const definition of snapshot.repositories) {
		const transactional = new ActionListeners<TransactionalPublication>();

		const afterCommit = new ActionListeners<AfterCommitPublication>();

		for (const effect of [
			...definition.effects,
			...snapshot.repositoryEffects
				.filter(
					(item) =>
						(isModelClass(item.definition)
							? snapshot.classes.get(item.definition)?.repository
							: item.definition) === definition,
				)
				.flatMap((item) => item.effects),
		]) {
			if (effect.transactional) {
				const listener = resolve(effect.transactional);

				if (typeof listener !== 'function') {
					throw new TypeError('Transactional listener must be a function.');
				}

				transactional.add(effect.action, async (publication) => {
					await listener(publication);
				});
			}

			if (effect.afterCommit) {
				const listener = resolve(effect.afterCommit);

				if (typeof listener === 'function') {
					afterCommit.add(effect.action, async ({ row, context, schedule }) => {
						await schedule(() => listener(row, context()));
					});
				} else if (
					listener &&
					typeof listener === 'object' &&
					'register' in listener &&
					typeof listener.register === 'function'
				) {
					const register = listener.register.bind(listener);

					afterCommit.add(effect.action, async ({ row, schedule }) => {
						await register(row, schedule);
					});
				} else {
					throw new TypeError('After-commit listener must be a function or registration.');
				}
			}
		}

		repositories.set(
			definition,
			Object.freeze({
				definition,
				dependencies: Object.freeze(definition.dependencies.map(resolve)),
				transactional,
				afterCommit,
			}),
		);
	}

	const models = new Map<AnyModelDefinition, PreparedModel>();

	const names = new Map<string, AnyModelDefinition>();

	for (const definition of snapshot.models) {
		models.set(
			definition,
			Object.freeze({
				definition,
				dependencies: Object.freeze(definition.dependencies.map(resolve)),
				observers: Object.freeze(
					definition.observers.map(resolve),
				) as readonly ModelObserver<unknown>[],
			}),
		);
		for (const name of [definition.name, ...definition.aliases]) {
			names.set(name, definition);
		}
	}

	return Object.freeze({ app, repositories, models, names, classes: snapshot.classes });
}

/** The session being attached; only transaction sessions carry transactional authority. */
type AttachedSession =
	| { readonly transactional: false; readonly session: DatabaseSession }
	| { readonly transactional: true; readonly session: TransactionSession };

interface SessionAuthority {
	readonly pool: RawPool;
	readonly branch: object;
	readonly assertActive: () => void;
	readonly run: <T>(work: () => T | Promise<T>) => Promise<T>;
	readonly registerRestore: (restore: () => undefined) => void;
	readonly root: () => DatabaseSession;
}

interface BoundRegistry {
	repository<R extends object, K extends keyof R & string, T extends BaseRepository<R, K>>(
		definition: RepositoryDefinition<R, K, T>,
	): T;
	model<C extends AnyModelClass>(
		model: C,
	): BoundModel<ClassModelRow<C>, ClassModelKey<C>, ClassModelInstance<C>>;
	model<R extends object, K extends keyof R & string, M extends Model<R, K>>(
		definition: ModelDefinition<R, K, M>,
	): BoundModel<R, K, M>;
}

/**
 * Bound repositories and model facades keyed by definition identity. A definition fixes its row,
 * key, repository and model types, so the value cached under it always has the types of any
 * caller holding that definition; `get` re-attaches them, and is the cache's one erasure point.
 */
function createDefinitionCache<D extends object>() {
	const entries = new Map<D, unknown>();

	return {
		get<V>(definition: D): V | undefined {
			return entries.get(definition) as V | undefined;
		},
		set(definition: D, value: unknown): void {
			entries.set(definition, value);
		},
	};
}

/** One closure per execution; every facade attaches exactly one constructor cache. */
function createBoundRegistryFactory(
	prepared: PreparedRegistry,
	context: ExecutionContext,
	ownership: OwnedExecution,
	configuredPool: (pool: RawPool) => object,
	modelSelection = true,
) {
	const execution = Object.freeze({});

	return {
		attach(attached: AttachedSession, authority: SessionAuthority): BoundRegistry {
			const { session, transactional } = attached;

			const transaction = attached.transactional ? attached.session : undefined;

			// Bind ownership immediately. A query-only session needs neither constructor cache.
			let repositories:
				ReturnType<typeof createDefinitionCache<AnyRepositoryDefinition>> | undefined;

			let models: ReturnType<typeof createDefinitionCache<AnyModelDefinition>> | undefined;

			let mutationPorts: ReturnType<typeof createMutationPorts> | undefined;

			const tenant = context.tenant;

			const registry: BoundRegistry = {
				repository<R extends object, K extends keyof R & string, T extends BaseRepository<R, K>>(
					definition: RepositoryDefinition<R, K, T>,
				): T {
					authority.assertActive();
					assertDefinition(definition, 'repository');
					const erased = definition;

					const template = prepared.repositories.get(erased);

					if (!template) {
						throw new TypeError(
							`Repository is not registered in this application. Repository: ${declarationName(erased)}.`,
						);
					}

					repositories ??= createDefinitionCache<AnyRepositoryDefinition>();
					const cached = repositories.get<T>(erased);

					if (cached) {
						return cached;
					}

					const binding = makeBinding<R, K>(template);

					const result = invokeWithDependencies<T>(
						template.definition.create,
						[binding],
						template.dependencies,
					);

					assertServicePayload(result);

					if (!(result instanceof BaseRepository) || getRepositoryBinding(result) !== binding) {
						throw new TypeError('Repository constructor returned the wrong binding.');
					}

					repositories.set(erased, result);

					return result;
				},
				model: bindModel,
			};

			/**
			 * Typed callers reach this through the {@link BoundRegistry} overloads, which tie
			 * `R`/`K`/`M` to their definition or class. The binding ports also resolve erased
			 * definitions and classes (morph maps, related names) with caller-supplied types, as
			 * `BindingPorts.model` declares, so the parameter admits those erased forms too.
			 */
			function bindModel<R extends object, K extends keyof R & string, M extends Model<R, K>>(
				definition:
					| ModelDefinition<R, K, M>
					| AuthoredModelClass<R, K, M>
					| AnyModelDefinition
					| AnyModelClass,
			): BoundModel<R, K, M> {
				authority.assertActive();
				const resolved =
					typeof definition === 'function' ? prepared.classes.get(definition) : definition;

				if (!resolved) {
					throw new TypeError(
						`Model is not registered in this application. Model: ${declarationName(definition)}. ` +
							'Add this model to the application database definitions.',
					);
				}

				assertDefinition(resolved, 'model');
				const erased = resolved;

				const template = prepared.models.get(erased);

				// Snapshot validation registers a repository for every registered model.
				const repository = prepared.repositories.get(erased.repository);

				if (!template || !repository) {
					throw new TypeError(
						`Model is not registered in this application. Model: ${declarationName(definition)}. ` +
							'Add this model to the application database definitions.',
					);
				}

				models ??= createDefinitionCache<AnyModelDefinition>();
				const cached = models.get<BoundModel<R, K, M>>(erased);

				if (cached) {
					return cached;
				}

				const binding = makeBinding<R, K>(repository, template);

				// R is the registered physical row; M extends Model<R,K>. The implementation
				// retains legacy conditional generic overloads whose covariance TS cannot prove.
				const facade = createBoundModel<R, K, M>(binding) as BoundModel<R, K, M>;

				models.set(erased, facade);

				return facade;
			}

			/*
			 * The prepared templates erase every definition's row and key types, so a binding is
			 * built on the erased row shape. Callers look the template up by the identity of
			 * their own definition, which fixes `R`/`K`; the overloads re-attach those types for
			 * that caller (the same invariant as `typedRepositoryDefinition`).
			 */
			function makeBinding<R extends object, K extends keyof R & string>(
				template: PreparedRepository,
			): RepositoryBinding<R, K>;
			function makeBinding<R extends object, K extends keyof R & string>(
				template: PreparedRepository,
				model: PreparedModel,
			): ModelBinding<R, K, BaseRepository<R, K>>;
			function makeBinding(
				template: PreparedRepository,
				model?: PreparedModel,
			): RepositoryBinding<Row, string> {
				// The prepared template erases the definition's row and key types; bound
				// repositories, hooks and reselection all work on the erased row shape.
				const definition = template.definition as RepoDef;

				mutationPorts ??= createMutationPorts(ownership, authority.assertActive);
				const mutation = mutationPorts;

				const binding: RepositoryBinding<Row, string> = {
					session,
					table: definition.table,
					dialect: authority.pool.dialect,
					capabilities: authority.pool.capabilities,
					run: authority.run,
					...(model
						? {
								definition: model.definition,
								repository: registry.repository(definition),
							}
						: {}),
				};

				const dehydrate = model?.definition.attributes.dehydrate;

				const ports: BindingPorts<Row, string> = {
					app: prepared.app,
					pool: authority.pool,
					branch: authority.branch,
					tenant,
					definition,
					hooks: definition.hooks,
					assertActive: authority.assertActive,
					repository: registry.repository,
					model: <R extends object, K extends keyof R & string, M extends Model<R, K>>(
						value:
							| ModelDefinition<R, K, M>
							| AuthoredModelClass<R, K, M>
							| AnyModelDefinition
							| AnyModelClass
							| string,
					) => {
						const def = typeof value === 'string' ? prepared.names.get(value) : value;

						if (!def) {
							throw new TypeError(
								`Unknown related model ${JSON.stringify(value)} on ` +
									`${declarationName(model?.definition ?? template.definition)}.`,
							);
						}

						return bindModel<R, K, M>(def);
					},
					assertMutation: (action) => {
						authority.assertActive();

						if (template.transactional.has(action) && !transactional) {
							throw new TypeError('Transactional listeners require an explicit transaction.');
						}
					},
					mutation: <V>(
						action: RepositoryAction,
						work: (repository: Repo) => V | Promise<V>,
					): Promise<V> => {
						ports.assertMutation(action);

						if (!template.transactional.has(action)) {
							return authority.run(() => work(registry.repository(definition)));
						}

						return session.transaction((child) => work(child.repository(definition)));
					},
					publish: async (action, row) => {
						authority.assertActive();
						const copied = Object.freeze({ ...row });

						if (template.transactional.has(action)) {
							// Writes reach here through `mutation`, which runs listener-bearing
							// actions in a transaction; a direct publish elsewhere is refused alike.
							if (!transaction) {
								throw new TypeError('Transactional listeners require an explicit transaction.');
							}

							await template.transactional.dispatch(
								action,
								Object.freeze({
									session: transaction,
									definition,
									action,
									row: copied,
								}),
							);
						}

						if (!template.afterCommit.has(action)) {
							return;
						}

						let publicationContext: AfterCommitRepositoryContext | undefined;

						await template.afterCommit.dispatch(action, {
							row: copied,
							context: () => {
								const database = authority.root();

								publicationContext ??= Object.freeze({
									database,
									execution: context,
									policy: createScopedPolicy(ownership, context, database),
								});

								return publicationContext;
							},
							schedule: async (work, batch) => {
								if (transaction) {
									transaction.afterCommit(work, batch);
								} else {
									batch?.collect(Object.freeze({}));
									await work();
								}
							},
						});
					},
					registerRestore: authority.registerRestore,
					mutate: <V>(entity: object, work: () => V | Promise<V>) =>
						mutation.mutate(entity, authority.run, work),
					assertEditable: mutation.assertEditable,
					assertBindable: mutation.assertBindable,
					dehydrate:
						model && dehydrate
							? (values) =>
									invokeWithDependencies<Partial<Row> | Promise<Partial<Row>>>(
										dehydrate,
										[values],
										model.dependencies,
									)
							: undefined,
					observers: model?.observers ?? [],
					scopes: model
						? model.definition.scopes.map(
								(scope) =>
									<Query extends object>(query: Query) =>
										invokeWithDependencies<Query>(scope, [query], model.dependencies),
							)
						: [],
					modelDefinition: model?.definition,
					construct: model
						? (state: ModelState<Row>, source: Entity | undefined) => {
								authority.assertActive();
								const result = constructHydratedModel(model.definition.construct, state, () =>
									invokeWithDependencies<Entity>(
										model.definition.construct,
										[state, binding, source],
										model.dependencies,
									),
								);

								assertServicePayload(result);

								if (!(result instanceof Model) || getModelBinding(result) !== binding) {
									throw new TypeError('Model constructor returned the wrong binding.');
								}

								return result;
							}
						: undefined,
				};

				return attachBindingPorts(binding, ports);
			}

			attachSessionIdentity(session, {
				app: prepared.app,
				execution,
				pool: authority.pool,
				configuredPool: configuredPool(authority.pool),
				transactional,
				modelSelection,
				tenant: context.tenant,
				signal: context.signal,
				assertActive: authority.assertActive,
				run: authority.run,
			});

			return registry;
		},
	};
}

export type { ModelObserver } from '@getstrata/core/database/definitions';
export type {
	AttachedSession,
	BoundRegistry,
	PreparedRegistry,
	RegistrySnapshot,
	SessionAuthority,
};
export { createBoundRegistryFactory, prepareRegistry, snapshotRegistry };
