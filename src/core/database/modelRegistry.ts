import type { ExecutionContext } from '../contracts/application';
import type { OwnedExecution } from '../contracts/executionOwnership';
import { assertServicePayload } from '../contracts/services';
import type { AnyServiceToken } from '../contracts/token';
import { serviceTokenKey } from '../contracts/token';
import type { FieldEncryptionKeyring } from '../crypto/fieldEncryption';
import { createScopedPolicy } from '../tenant/scopedDatabasePolicy';

import { snapshotTable } from './definitionSnapshot';
import type {
	AfterCommitModelContext,
	AfterCommitModelScheduler,
	AnyModelDefinition,
	BoundModel,
	ModelBinding,
	ModelDefinition,
	ModelEffectsDeclaration,
	ModelObserver,
	ModelState,
	MutationAction,
	TableBinding,
} from './definitions';
import { assertDefinition, assertModelEffectsDeclaration } from './definitions';
import type { AccountEmails, RawPool } from './driverPorts';
import {
	type EncryptedColumn,
	encryptedColumnsOf,
	type TableCipher,
	tableCipher,
} from './encryptedColumns';
import { registerEncryptedTables } from './encryptedModels';
import type {
	AnyModelClass,
	AuthoredModelClass,
	ClassModelInstance,
	ClassModelKey,
	ClassModelRow,
} from './modelAuthoring';
import {
	attachBindingPorts,
	attachSessionIdentity,
	type BindingPorts,
	constructHydratedModel,
	createMutationPorts,
} from './ormInternal';
import {
	createBoundModel,
	createClassModelDefinition,
	getModelBinding,
	getTableBinding,
	isModelClass,
	Model,
	modelStatics,
	TableQuery,
} from './ormRuntime';
import type { DatabaseSession } from './session';
import type { TableDefinition } from './table';
import type { TransactionSession } from './transactionSession';

type Row = Record<string, unknown>;

type Entity = Model<Row, string>;

type TransactionalPublication = Readonly<{
	session: TransactionSession;
	definition: AnyModelDefinition;
	action: MutationAction;
	row: Readonly<Row>;
}>;

/** What the registry's after-commit wrapper receives before calling the declared listener. */
type AfterCommitPublication = Readonly<{
	row: Readonly<Row>;
	context: () => AfterCommitModelContext;
	schedule: AfterCommitModelScheduler;
}>;

/** Ordered async listeners per mutation; a dispatch awaits each in registration order. */
class ActionListeners<P> {
	readonly #listeners = new Map<MutationAction, Map<symbol, (payload: P) => Promise<void>>>();

	add(
		action: MutationAction,
		token: AnyServiceToken,
		listener: (payload: P) => Promise<void>,
	): void {
		let listeners = this.#listeners.get(action);

		if (!listeners) {
			listeners = new Map();
			this.#listeners.set(action, listeners);
		}

		listeners.set(serviceTokenKey(token), listener);
	}

	size(action: MutationAction): number {
		return this.#listeners.get(action)?.size ?? 0;
	}

	has(action: MutationAction): boolean {
		return this.#listeners.has(action);
	}

	async dispatch(action: MutationAction, payload: P): Promise<void> {
		for (const listener of this.#listeners.get(action)?.values() ?? []) {
			await listener(payload);
		}
	}
}

type BulkPublication = Readonly<{ affected: number; schedule: AfterCommitModelScheduler }>;

interface PreparedModel {
	readonly bulk: ActionListeners<BulkPublication>;
	readonly transactional: ActionListeners<TransactionalPublication>;
	readonly afterCommit: ActionListeners<AfterCommitPublication>;
	readonly definition: AnyModelDefinition;
	readonly dependencies: readonly unknown[];
	readonly observers: readonly ModelObserver<unknown>[];
	/** Set on the account model. */
	readonly emails: AccountEmails['where'] | undefined;
}

interface PreparedRegistry {
	readonly app: object;

	readonly models: ReadonlyMap<AnyModelDefinition, PreparedModel>;
	readonly names: ReadonlyMap<string, AnyModelDefinition>;
	readonly classes: ReadonlyMap<AnyModelClass, AnyModelDefinition>;
	/** The ciphers of the tables with encrypted columns, by table name. */
	readonly encrypted: ReadonlyMap<string, TableCipher>;
}

interface RegistrySnapshot {
	readonly classes: ReadonlyMap<AnyModelClass, AnyModelDefinition>;

	readonly models: readonly AnyModelDefinition[];
	readonly dependencies: readonly AnyServiceToken[];
	readonly modelEffects: readonly ModelEffectsDeclaration[];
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
 * callers that receive a model still check the result at runtime, while dehydrate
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
	models: readonly (AnyModelDefinition | AnyModelClass)[] = [],
	modelEffects: readonly ModelEffectsDeclaration[] = [],
): RegistrySnapshot {
	const classDefinitions = new Map<AnyModelClass, AnyModelDefinition>();

	const resolvedModels = definitionArray(models).map((model) => {
		if (!isModelClass(model)) {
			return model;
		}

		if (classDefinitions.has(model)) {
			throw new TypeError('Duplicate model class.');
		}

		const definition = createClassModelDefinition(model);

		classDefinitions.set(model, definition);

		return definition;
	});

	modelEffects = definitionArray(modelEffects);
	const names = new Set<string>();

	const definitions = new Set<AnyModelDefinition>();

	const dependencies: AnyServiceToken[] = [];

	const add = (token: AnyServiceToken) => {
		if (!dependencies.some((existing) => serviceTokenKey(existing) === serviceTokenKey(token))) {
			dependencies.push(token);
		}
	};

	const collectEffects = (effects: ModelEffectsDeclaration['effects']) => {
		for (const effect of effects) {
			if (effect.transactional) {
				add(effect.transactional);
			}

			if (effect.afterCommit) {
				add(effect.afterCommit);
			}
		}
	};

	for (const definition of resolvedModels) {
		assertDefinition(definition, 'model');

		if (definitions.has(definition)) {
			throw new TypeError('Duplicate model definition.');
		}

		definitions.add(definition);
		for (const name of [definition.name, ...definition.aliases]) {
			if (names.has(name)) {
				throw new TypeError(`Duplicate model alias "${name}".`);
			}

			names.add(name);
		}

		const columns = definition.table.columns;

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
		collectEffects(definition.effects);
	}

	for (const declaration of modelEffects) {
		assertModelEffectsDeclaration(declaration);
		const model = isModelClass(declaration.definition)
			? classDefinitions.get(declaration.definition)
			: declaration.definition;

		if (!model || !definitions.has(model)) {
			throw new TypeError('Effect model is not registered.');
		}

		collectEffects(declaration.effects);
		declaration.observers?.forEach(add);
	}

	return Object.freeze({
		models: Object.freeze(resolvedModels),
		classes: classDefinitions,
		dependencies: Object.freeze(dependencies),
		modelEffects,
	});
}

/**
 * One cipher per table with encrypted columns, whichever of its models declares them, so no
 * binding of that table reads or writes it another way.
 */
function bindCiphers(
	definitions: readonly AnyModelDefinition[],
	account: AnyModelDefinition | undefined,
	fieldKeys: (() => FieldEncryptionKeyring | undefined) | undefined,
): PreparedRegistry['encrypted'] {
	const declared = new Map<
		string,
		{ primaryKey: string; columns: Record<string, EncryptedColumn & { readonly model: string }> }
	>();

	for (const definition of definitions) {
		const table = definition.table;

		const columns = encryptedColumnsOf(table.encrypted, definition === account);

		if (Object.keys(columns).length === 0) {
			continue;
		}

		const found = declared.get(table.name) ?? { primaryKey: table.primaryKey, columns: {} };

		for (const [name, column] of Object.entries(columns)) {
			const other = found.columns[name];

			// The table has one cipher, so two declarations would leave one of them unused.
			if (other && (other.lookup !== column.lookup || other.normalize !== column.normalize)) {
				throw new TypeError(
					`Models ${other.model} and ${definition.name} declare ${table.name}.${name} differently: use one declaration.`,
				);
			}

			found.columns[name] = { ...column, model: definition.name };
		}

		declared.set(table.name, found);
	}

	const keyring = declared.size > 0 ? fieldKeys?.() : undefined;

	return new Map(
		[...declared].map(([name, { primaryKey, columns }]) => [
			name,
			tableCipher(name, primaryKey, columns, keyring),
		]),
	);
}

/** The table with its cipher bound; `cipher: null` asks for the stored form. */
function withCipher<R extends object, K extends keyof R & string>(
	ciphers: PreparedRegistry['encrypted'],
	table: TableDefinition<R, K>,
): TableDefinition<R, K> {
	const cipher = ciphers.get(table.name);

	if (table.cipher === null || (cipher && table.cipher === cipher)) {
		return table;
	}

	if (cipher) {
		return snapshotTable({ ...table, cipher });
	}

	if (table.encrypted) {
		throw new TypeError(
			`Table ${table.name} declares encrypted columns, but no registered model does.`,
		);
	}

	return table;
}

function prepareRegistry(
	snapshot: RegistrySnapshot,
	values: readonly unknown[],
	app: object,
	accountEmails?: AccountEmails,
	fieldKeys?: () => FieldEncryptionKeyring | undefined,
): PreparedRegistry {
	const account = accountEmails && snapshot.classes.get(accountEmails.model);

	const supplied = new Map(
		snapshot.dependencies.map((token, index) => [serviceTokenKey(token), values[index]]),
	);

	const resolve = (token: AnyServiceToken) => supplied.get(serviceTokenKey(token));

	const models = new Map<AnyModelDefinition, PreparedModel>();

	const names = new Map<string, AnyModelDefinition>();

	for (const definition of snapshot.models) {
		const transactional = new ActionListeners<TransactionalPublication>();

		const afterCommit = new ActionListeners<AfterCommitPublication>();

		const bulk = new ActionListeners<BulkPublication>();

		const declared = snapshot.modelEffects.filter(
			(item) =>
				(isModelClass(item.definition)
					? snapshot.classes.get(item.definition)
					: item.definition) === definition,
		);

		for (const effect of [...definition.effects, ...declared.flatMap((item) => item.effects)]) {
			if (effect.transactional) {
				const listener = resolve(effect.transactional);

				if (typeof listener !== 'function') {
					throw new TypeError('Transactional listener must be a function.');
				}

				transactional.add(effect.action, effect.transactional, async (publication) => {
					await listener(publication);
				});
			}

			if (effect.afterCommit) {
				const listener = resolve(effect.afterCommit);

				if (typeof listener === 'function') {
					afterCommit.add(effect.action, effect.afterCommit, async ({ row, context, schedule }) => {
						await schedule(() => listener(row, context()));
					});
				} else if (
					listener &&
					typeof listener === 'object' &&
					'register' in listener &&
					typeof listener.register === 'function'
				) {
					const register = listener.register.bind(listener);

					if ('registerBulk' in listener && typeof listener.registerBulk === 'function') {
						const registerBulk = listener.registerBulk.bind(listener);

						bulk.add(effect.action, effect.afterCommit, async ({ affected, schedule }) => {
							await registerBulk(affected, schedule);
						});
					}

					afterCommit.add(effect.action, effect.afterCommit, async ({ row, context, schedule }) => {
						await register(row, schedule, context);
					});
				} else {
					throw new TypeError('After-commit listener must be a function or registration.');
				}
			}
		}

		models.set(
			definition,
			Object.freeze({
				definition,
				dependencies: Object.freeze(definition.dependencies.map(resolve)),
				transactional,
				afterCommit,
				bulk,
				emails: definition === account ? accountEmails?.where : undefined,
				observers: Object.freeze(
					[...definition.observers, ...declared.flatMap((item) => item.observers ?? [])].map(
						resolve,
					),
				) as readonly ModelObserver<unknown>[],
			}),
		);
		for (const name of [definition.name, ...definition.aliases]) {
			names.set(name, definition);
		}
	}

	const encrypted = bindCiphers(
		snapshot.models,
		accountEmails?.encrypted ? account : undefined,
		fieldKeys,
	);

	if (encrypted.size > 0) {
		registerEncryptedTables();
	}

	return Object.freeze({ app, models, names, classes: snapshot.classes, encrypted });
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
	table<R extends object, K extends keyof R & string>(
		table: TableDefinition<R, K>,
	): TableQuery<R, K>;
	model<C extends AnyModelClass>(
		model: C,
	): BoundModel<ClassModelRow<C>, ClassModelKey<C>, ClassModelInstance<C>>;
	model<R extends object, K extends keyof R & string, M extends Model<R, K>>(
		definition: ModelDefinition<R, K, M>,
	): BoundModel<R, K, M>;
}

/**
 * Bound model facades keyed by definition identity. A definition fixes its row,
 * key and model types, so the value cached under it always has the types of any
 * caller holding that definition; `get` re-attaches them, and is the cache's one erasure point.
 */
function createDefinitionCache<D extends object>() {
	const entries = new WeakMap<D, unknown>();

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

			// Query-only sessions never construct a model facade.
			let tables: ReturnType<typeof createDefinitionCache<object>> | undefined;

			let models: ReturnType<typeof createDefinitionCache<AnyModelDefinition>> | undefined;

			let mutationPorts: ReturnType<typeof createMutationPorts> | undefined;

			const tenant = context.tenant;

			const schedule: AfterCommitModelScheduler = async (work, batch) => {
				if (transaction) {
					transaction.afterCommit(work, batch);
				} else {
					batch?.collect(Object.freeze({}));
					await ownership.afterCommit(async () => {
						await work();
					});
				}
			};

			const registry: BoundRegistry = {
				table<R extends object, K extends keyof R & string>(table: TableDefinition<R, K>) {
					// Only immutable snapshots are keys. TableQuery checks the live session on
					// every construction, including a cache hit. Guard new input before reading it.
					let binding = tables?.get<TableBinding<R, K>>(table);

					if (!binding) {
						authority.assertActive();
						const metadata = snapshotTable(table);

						binding = makeBinding<R, K>({ table: metadata });
						tables ??= createDefinitionCache<object>();
						tables.set(metadata, binding);
					}

					return new TableQuery(binding);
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

				if (!template) {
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

				const binding = makeBinding<R, K>({ model: template });

				// R is the registered physical row; M extends Model<R,K>. The implementation
				// has conditional generic overloads whose covariance TS cannot prove.
				const facade = createBoundModel<R, K, M>(binding) as BoundModel<R, K, M>;

				models.set(erased, facade);

				return facade;
			}

			// Typed entry points preserve the row/key pair. Only the application registry
			// needs to erase them in order to cache different models in a single map.
			function makeBinding<R extends object, K extends keyof R & string>(input: {
				model: PreparedModel;
			}): ModelBinding<R, K>;
			function makeBinding<R extends object, K extends keyof R & string>(input: {
				table: TableDefinition<R, K>;
			}): TableBinding<R, K>;
			function makeBinding(
				input: { model: PreparedModel } | { table: TableDefinition<Row, string> },
			): TableBinding<Row, string> {
				const model = 'model' in input ? input.model : undefined;

				const definition = model?.definition as ModelDefinition<Row, string, Entity> | undefined;

				const table = withCipher(
					prepared.encrypted,
					'table' in input
						? input.table
						: (input.model.definition.table as TableDefinition<Row, string>),
				);

				mutationPorts ??= createMutationPorts(ownership, authority.assertActive);
				const mutation = mutationPorts;

				const binding: TableBinding<Row, string> = {
					session,
					table,
					dialect: authority.pool.dialect,
					capabilities: authority.pool.capabilities,
					run: authority.run,
					...(definition ? { definition } : {}),
				};

				const dehydrate = model?.definition.attributes.dehydrate;

				const ports: BindingPorts<Row, string> = {
					app: prepared.app,
					pool: authority.pool,
					branch: authority.branch,
					transactional,
					tenant,
					onSession(selected) {
						return definition
							? modelStatics(selected.model(definition)).binding
							: getTableBinding(selected.table(table));
					},
					hooks: definition?.hooks,
					assertActive: authority.assertActive,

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
									`${declarationName(definition ?? table)}.`,
							);
						}

						return bindModel<R, K, M>(def);
					},
					assertMutation: (action, kind) => {
						authority.assertActive();

						// Set-based operations cannot provide the individual records these listeners require.
						if (
							kind === 'bulk' &&
							model &&
							(model.transactional.has(action) ||
								model.afterCommit.size(action) !== model.bulk.size(action))
						) {
							throw new TypeError(
								`Bulk writes cannot deliver ${action} row effects. Use individual model writes in a transaction.`,
							);
						}

						if (model?.transactional.has(action) && !transactional) {
							throw new TypeError('Transactional listeners require an explicit transaction.');
						}
					},
					mutation: <V>(
						action: MutationAction,
						work: (target: TableBinding<Row, string>) => V | Promise<V>,
					): Promise<V> => {
						ports.assertMutation(action);

						if (!model?.transactional.has(action)) {
							return authority.run(() => work(binding));
						}

						return session.transaction((child) => work(ports.onSession(child)));
					},
					publishBulk: (action, affected) => {
						if (affected > 0 && model?.bulk.has(action)) {
							return model.bulk.dispatch(action, { affected, schedule });
						}
					},
					publish: async (action, row) => {
						authority.assertActive();

						if (!model || (!model.transactional.has(action) && !model.afterCommit.has(action))) {
							return;
						}

						const copied = Object.freeze({ ...row });

						if (model.transactional.has(action)) {
							// Writes reach here through `mutation`, which runs listener-bearing
							// actions in a transaction; a direct publish elsewhere is refused alike.
							if (!transaction) {
								throw new TypeError('Transactional listeners require an explicit transaction.');
							}

							await model.transactional.dispatch(
								action,
								Object.freeze({
									session: transaction,
									definition: model.definition,
									action,
									row: copied,
								}),
							);
						}

						if (!model.afterCommit.has(action)) {
							return;
						}

						let publicationContext: AfterCommitModelContext | undefined;

						await model.afterCommit.dispatch(action, {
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
							schedule,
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
					emails: model?.emails,
					ciphers: prepared.encrypted,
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
				ciphers: prepared.encrypted,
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

export type { ModelObserver } from './definitions';
export type { AttachedSession, BoundRegistry, PreparedRegistry, SessionAuthority };
export { createBoundRegistryFactory, prepareRegistry, snapshotRegistry };
