import { isDeepStrictEqual } from 'node:util';

import type { AnyModelDefinition, BoundModel, ModelBinding, ModelState } from './definitions';
import { installModelAccess, type ModelPort } from './modelAccess.ts';
import {
	applyCasts,
	type CastType,
	changedAttributes,
	dehydrateValue,
	filterMassAssignable,
	hydrateDates,
	hydrateValue,
	snapshotAttributes,
} from './modelAttributes.ts';
import type {
	AnyModelClass,
	ClassModelInstance,
	ClassModelKey,
	ClassModelRow,
} from './modelAuthoring';
import {
	loadBelongsToInto,
	loadBelongsToManyInto,
	loadHasManyInto,
	loadHasOneInto,
	loadRelations,
} from './modelEagerLoaders.ts';
import { modelFacade } from './modelFacade.ts';
import {
	deleteModel,
	forceDeleteModel,
	incrementModel,
	persistedModelKey,
	refreshModel,
	replicateModel,
	restoreModel,
	saveModel,
} from './modelPersistence.ts';
import {
	type ModelAttributes,
	type ModelProjection,
	ModelQuery,
	type ModelQueryResult,
} from './modelQuery.ts';
import {
	buildBelongsTo,
	buildBelongsToMany,
	buildHasMany,
	buildHasManyThrough,
	buildHasOne,
	buildMorphMany,
	buildMorphOne,
	buildMorphTo,
} from './modelRelationBuilders.ts';
import type {
	LoadedModelRelation,
	ModelRelation,
	ModelRelationFor,
	ModelRelationInput,
	ModelRelationName,
	RelatedRef,
} from './modelRelationTypes';
import { serializeModel } from './modelSerialization.ts';
import {
	currentModelSession,
	getBindingPorts,
	recordBinding,
	runSelectedModelSession,
	scopeWorkspace,
	takeHydrationState,
} from './ormInternal';
import {
	detectNPlusOne,
	expectsDatabaseQueryCount,
	preventLazyLoading,
	withQueryMetrics,
} from './queryDiagnostics';
import { assertWriteData, escapeLike, op } from './queryExpression.ts';
import type { QueryExpression } from './queryExpression.ts';
import { snapshotQueryPlan } from './queryPlanSnapshot.ts';
import type { BelongsToRelationQuery } from './relations/belongsTo.ts';
import type { BelongsToManyRelationQuery } from './relations/belongsToMany.ts';
import type { HasManyRelationQuery } from './relations/hasMany.ts';
import type { HasManyThroughRelationQuery } from './relations/hasManyThrough.ts';
import type { HasOneRelationQuery } from './relations/hasOne.ts';
import type { MorphManyRelationQuery } from './relations/morphMany.ts';
import type { MorphOneRelationQuery } from './relations/morphOne.ts';
import type { MorphToRelationQuery } from './relations/morphTo.ts';
import type {
	BelongsToManyRelation,
	BelongsToRelation,
	HasManyRelation,
	HasOneRelation,
} from './relationships.ts';
import type { DatabaseSession, TransactionOptions, TransactionSession } from './session';
import type { TableDefinition } from './table';
import type { TableQuery } from './tableQuery.ts';
import { runTransactionAttempts } from './transactionAttempts.ts';
import type { ModelWriteValues, QueryJsonValue, QueryOptions } from './types.ts';

/*
 * Model owns instance state (private fields) and its mutation/snapshot discipline. Facade,
 * declaration, persistence, serialisation, eager-loading and relation-builder logic live in
 * sibling modules (modelFacade, modelDeclaration, modelPersistence, modelSerialization,
 * modelEagerLoaders, modelRelationBuilders) and reach private state only through ModelPort.
 */

type NumericColumn<TEntity> = {
	[Key in keyof TEntity & string]: unknown extends TEntity[Key]
		? Key
		: NonNullable<TEntity[Key]> extends number | bigint
			? Key
			: never;
}[keyof TEntity & string];

type ClassBinding<C extends AnyModelClass> = BoundModel<
	ClassModelRow<C>,
	ClassModelKey<C>,
	ClassModelInstance<C>
>;

export const DB = Object.freeze({
	detectNPlusOne,
	expectsDatabaseQueryCount,
	preventLazyLoading,
	withQueryMetrics,
	run<T>(session: DatabaseSession | TransactionSession, work: () => T | Promise<T>): Promise<T> {
		return runSelectedModelSession(session, work);
	},
	table<R extends object, K extends keyof R & string>(table: TableDefinition<R, K>) {
		return currentModelSession().table(table);
	},
	/**
	 * `attempts` runs the outermost transaction again when PostgreSQL aborts it for a
	 * serialization failure or a deadlock. The work must be safe to repeat: after-commit work
	 * and dispatched jobs of a failed attempt never run, but other effects do.
	 */
	async transaction<T>(
		work: (tx: TransactionSession) => T | Promise<T>,
		options?: TransactionOptions & { readonly attempts?: number },
	): Promise<T> {
		const session = currentModelSession();

		if ('requestRollback' in session) {
			if (options?.attempts !== undefined) {
				throw new TypeError(
					'Transaction attempts apply to the outermost transaction, and this one is inside another. With workspaces, each request and withWorkspace call is a transaction.',
				);
			}

			if (options !== undefined) {
				throw new TypeError('Transaction options require a root transaction.');
			}

			return session.transaction(work);
		}

		const { attempts = 1, ...settings } = options ?? {};

		return runTransactionAttempts(() => session.transaction(work, settings), attempts);
	},
});

class Model<TEntity extends object, PrimaryKey extends keyof TEntity & string> {
	static readonly query = function <C extends AnyModelClass>(this: C) {
		return currentModelSession().model(this).query();
	};

	static readonly where = function <C extends AnyModelClass>(
		this: C,
		...args: Parameters<ClassBinding<NoInfer<C>>['where']>
	) {
		return currentModelSession()
			.model(this)
			.where(...args);
	};

	static readonly with = function <C extends AnyModelClass>(
		this: C,
		...args: Parameters<ClassBinding<NoInfer<C>>['with']>
	) {
		return currentModelSession()
			.model(this)
			.with(...args);
	};

	static readonly find = function <C extends AnyModelClass>(
		this: C,
		...args: Parameters<ClassBinding<NoInfer<C>>['find']>
	) {
		return currentModelSession()
			.model(this)
			.find(...args);
	};

	static readonly findOrFail = function <C extends AnyModelClass>(
		this: C,
		...args: Parameters<ClassBinding<NoInfer<C>>['findOrFail']>
	) {
		return currentModelSession()
			.model(this)
			.findOrFail(...args);
	};

	static readonly create = function <C extends AnyModelClass>(
		this: C,
		...args: Parameters<ClassBinding<NoInfer<C>>['create']>
	) {
		return currentModelSession()
			.model(this)
			.create(...args);
	};

	static readonly all = function <C extends AnyModelClass>(
		this: C,
		...args: Parameters<ClassBinding<NoInfer<C>>['all']>
	) {
		return currentModelSession()
			.model(this)
			.all(...args);
	};

	static readonly count = function <C extends AnyModelClass>(this: C) {
		return currentModelSession().model(this).count();
	};

	static readonly firstWhere = function <C extends AnyModelClass>(
		this: C,
		...args: Parameters<ClassBinding<NoInfer<C>>['firstWhere']>
	) {
		return currentModelSession()
			.model(this)
			.firstWhere(...args);
	};

	static readonly firstOrNew = function <C extends AnyModelClass>(
		this: C,
		...args: Parameters<ClassBinding<NoInfer<C>>['firstOrNew']>
	) {
		return currentModelSession()
			.model(this)
			.firstOrNew(...args);
	};

	static readonly firstOrCreate = function <C extends AnyModelClass>(
		this: C,
		...args: Parameters<ClassBinding<NoInfer<C>>['firstOrCreate']>
	) {
		return currentModelSession()
			.model(this)
			.firstOrCreate(...args);
	};

	static readonly updateOrCreate = function <C extends AnyModelClass>(
		this: C,
		...args: Parameters<ClassBinding<NoInfer<C>>['updateOrCreate']>
	) {
		return currentModelSession()
			.model(this)
			.updateOrCreate(...args);
	};

	static readonly withCount = function <
		C extends AnyModelClass,
		Name extends ModelRelationName<ClassModelInstance<NoInfer<C>>>,
		Alias extends string = `${Name}_count`,
	>(this: C, name: Name, alias?: Alias) {
		return currentModelSession().model(this).query().withCount(name, alias);
	};

	static readonly whereHas = function <
		C extends AnyModelClass,
		Name extends ModelRelationName<ClassModelInstance<NoInfer<C>>>,
	>(
		this: C,
		name: Name,
		constrain?: (query: ModelRelationFor<ClassModelInstance<NoInfer<C>>, Name>) => void,
	) {
		return currentModelSession().model(this).whereHas(name, constrain);
	};

	static readonly exists = function <C extends AnyModelClass>(this: C): Promise<boolean> {
		return currentModelSession().model(this).query().exists();
	};

	static readonly insertMany = function <C extends AnyModelClass>(
		this: C,
		...args: Parameters<ClassBinding<NoInfer<C>>['insertMany']>
	) {
		return currentModelSession()
			.model(this)
			.insertMany(...args);
	};

	static readonly withTrashed = function <C extends AnyModelClass>(this: C) {
		return currentModelSession().model(this).withTrashed();
	};

	static readonly onlyTrashed = function <C extends AnyModelClass>(this: C) {
		return currentModelSession().model(this).onlyTrashed();
	};

	#attributes: TEntity;
	#originalAttributes: Partial<TEntity>;
	#lastWrite: readonly string[] | undefined;
	#exists: boolean;
	#loadedRelations: Record<string, unknown> = {};
	#hiddenOverrides: Set<string>;
	#visibleOverrides: string[] | undefined;
	#revealed: Set<string>;
	#appended: string[];
	#binding: ModelBinding<TEntity, PrimaryKey>;
	/** The workspace this record was loaded or made in. */
	#workspace: number | undefined;

	constructor(state: ModelState<TEntity>, binding: ModelBinding<TEntity, PrimaryKey>) {
		if (
			state === null ||
			typeof state !== 'object' ||
			!binding ||
			!state.attributes ||
			!state.original
		) {
			throw new TypeError(
				'Models require a database session. Use database.model(ModelClass).newRecord(values) or create(values).',
			);
		}

		this.#binding = binding;
		this.#workspace = scopeWorkspace(binding);
		const owned = takeHydrationState(state);

		this.#attributes = (owned ? state.attributes : snapshotAttributes(state.attributes)) as TEntity;
		this.#originalAttributes = owned ? state.original : snapshotAttributes(state.original);
		this.#exists = state.exists;
		this.#hiddenOverrides = new Set(state.hidden);
		this.#visibleOverrides = state.visible === undefined ? undefined : [...state.visible];
		this.#revealed = new Set(state.revealed);
		this.#appended = [...state.appends];
	}

	protected get attributes(): TEntity {
		return this.#attributes;
	}

	/** Before every operation on the record; see `recordBinding`. */
	#follow(): ModelBinding<TEntity, PrimaryKey> {
		this.#binding = recordBinding(this, this.#binding, this.#workspace);

		return this.#binding;
	}

	/** Loaded relations hold rows of one workspace, so the record stays with it from then on. */
	#hold(): void {
		const binding = this.#follow();

		this.#workspace ??= scopeWorkspace(binding);
	}

	static {
		installModelAccess({
			binding: (entity) => entity.#binding,
			follow: (entity) => entity.#follow(),
			relations: (entity) => entity.#loadedRelations,
			hold: (entity) => entity.#hold(),
			state: (entity) => ({
				attributes: snapshotAttributes(entity.#attributes),
				original: snapshotAttributes(entity.#originalAttributes),
				exists: entity.#exists,
				hidden: [...entity.#hiddenOverrides],
				visible: entity.#visibleOverrides === undefined ? undefined : [...entity.#visibleOverrides],
				revealed: [...entity.#revealed],
				appends: [...entity.#appended],
			}),
			accept: (entity, record) => entity.#acceptPersistedAttributes(record),
			acceptRelation: (entity, record, key) => entity.#acceptReturnedColumn(record, key),
			saveRelated: (entity, forced) =>
				entity.#mutateSnapshot(forced, (attributes, id, values) => {
					getBindingPorts(entity.#binding).assertMutation(entity.#exists ? 'updated' : 'created');
					entity.#attributes = attributes;
					Object.assign(entity.#attributes, values);

					return entity.#save(id);
				}),
		});
	}

	/** Accept only the written foreign key or soft-delete marker. Other attributes can contain unsaved edits. */
	#acceptReturnedColumn(record: TEntity, key: keyof TEntity & string): void {
		const previous = this.#attributes[key];

		const hadKey = Object.hasOwn(this.#attributes, key);

		const original = this.#originalAttributes;

		const lastWrite = this.#lastWrite;

		const loaded = this.#loadedRelations;

		const value = modelFacade(this).hydrateAttributes(record)[key];

		getBindingPorts(this.#binding).registerRestore(() => {
			if (Object.is(this.#attributes[key], value)) {
				if (hadKey) {
					this.#attributes[key] = previous;
				} else {
					Reflect.deleteProperty(this.#attributes, key);
				}
			}

			this.#originalAttributes = original;
			this.#lastWrite = lastWrite;
			this.#loadedRelations = loaded;

			return undefined;
		});
		this.#attributes[key] = value;
		this.#originalAttributes = { ...original, [key]: value };
		this.#lastWrite = [key];
		// A column may back several independently named or constrained relations.
		this.#loadedRelations = {};
	}

	#acceptPersistedAttributes(record: TEntity, columns?: readonly string[]): void {
		const ports = getBindingPorts(this.#binding);

		let written: Partial<TEntity>;

		if (ports.transactional) {
			const original = this.#originalAttributes;

			const lastWrite = this.#lastWrite;

			const beforeWrite = snapshotAttributes<Partial<TEntity>>(this.#attributes);

			const existed = this.#exists;

			written = beforeWrite;

			// Admission precedes hydration and acceptance. Restoration touches only native
			// base state: subclass methods, casts and observers never run in finalization.
			ports.registerRestore(() => {
				this.#attributes = {
					...beforeWrite,
					...changedAttributes(this.#attributes, written),
				} as TEntity;
				this.#originalAttributes = original;
				this.#lastWrite = lastWrite;
				this.#exists = existed;

				return undefined;
			});
		} else {
			// A root session has no rollback history. Preserve admission before hydration
			// without cloning a prior row and retaining a callback that can never run.
			ports.assertActive();
		}

		const hydrated = modelFacade(this).hydrateAttributes(record);

		written = snapshotAttributes<Partial<TEntity>>(hydrated);
		this.#attributes = hydrated;
		this.#originalAttributes = written;
		this.#lastWrite = columns ?? Object.keys(record);
		this.#exists = true;
	}

	#port(): ModelPort<TEntity, PrimaryKey> {
		return {
			binding: this.#binding,
			ownAttributes: () => this.#attributes,
			attributes: () => this.attributes,
			exists: () => this.#exists,
			markDeleted: () => {
				const existed = this.#exists;

				getBindingPorts(this.#binding).registerRestore(() => {
					this.#exists = existed;

					return undefined;
				});
				this.#exists = false;
			},
			original: () => this.#originalAttributes,
			accept: (record, columns) => this.#acceptPersistedAttributes(record, columns),
			relations: () => this.#loadedRelations,
		};
	}

	get $exists(): boolean {
		return this.#exists;
	}

	get<K extends keyof TEntity & string>(key: K): TEntity[K] {
		return this.attributes[key];
	}

	get id(): TEntity[PrimaryKey] {
		return this.attributes[this.primaryKey()];
	}

	/** A typed snapshot of this instance’s current attributes. */
	get data(): Readonly<TEntity> {
		return this.toObject();
	}

	toObject(): TEntity {
		return { ...this.attributes };
	}

	toArray(): Record<string, unknown> {
		return serializeModel(this, modelFacade(this), {
			attributes: () => this.attributes,
			hidden: this.#hiddenOverrides,
			visible: this.#visibleOverrides,
			revealed: this.#revealed,
			appended: this.#appended,
			relations: this.#loadedRelations,
			serializeRelatedModel: (value) => (value instanceof Model ? value.toJSON() : undefined),
		});
	}

	toJSON(): Record<string, unknown> {
		return this.toArray();
	}

	makeHidden(...keys: string[]): this {
		getBindingPorts(this.#follow()).assertEditable(this);
		for (const key of keys) {
			this.#revealed.delete(key);
			this.#hiddenOverrides.add(key);
		}

		return this;
	}

	makeVisible(...keys: string[]): this {
		getBindingPorts(this.#follow()).assertEditable(this);

		for (const key of keys) {
			this.#hiddenOverrides.delete(key);
			this.#revealed.add(key);
		}

		return this;
	}

	append(...keys: string[]): this {
		getBindingPorts(this.#follow()).assertEditable(this);
		this.#appended.push(...keys);

		return this;
	}

	protected primaryKey(): PrimaryKey {
		return this.#binding.table.primaryKey;
	}

	#mutateSnapshot<A, V>(
		input: A,
		work: (attributes: TEntity, id: TEntity[PrimaryKey], captured: A) => V | Promise<V>,
	): Promise<V> {
		try {
			this.#follow();
		} catch (error) {
			return Promise.reject(error);
		}

		getBindingPorts(this.#binding).assertEditable(this);
		let attributes: TEntity;

		let captured: A;

		try {
			assertWriteData(this.#attributes);
			attributes = snapshotAttributes(this.#attributes);
			captured = snapshotQueryPlan(input);
		} catch (error) {
			return this.#binding.run(() => {
				throw error;
			});
		}
		const id = attributes[this.#binding.table.primaryKey];

		return getBindingPorts(this.#binding).mutate(this, () => work(attributes, id, captured));
	}

	save(): Promise<this> {
		return this.#mutateSnapshot(undefined, (attributes, id) => {
			getBindingPorts(this.#binding).assertMutation(this.#exists ? 'updated' : 'created');
			this.#attributes = attributes;

			return this.#save(id);
		});
	}

	#save(targetId: TEntity[PrimaryKey]): Promise<this> {
		return saveModel(this, this.#port(), targetId);
	}

	update(changes: ModelWriteValues<TEntity>): Promise<this> {
		return this.#mutateSnapshot(changes, (attributes, id, snapshot) => {
			getBindingPorts(this.#binding).assertMutation(this.#exists ? 'updated' : 'created');
			const ModelClass = modelFacade(this);

			const assignable = filterMassAssignable(ModelClass.$fillable, ModelClass.$guarded, snapshot);

			this.#attributes = attributes;
			Object.assign(this.#attributes, hydrateDates(assignable, ModelClass.$casts));

			return this.#save(id);
		});
	}

	/** Compare persisted identity in the same model definition, application, pool and tenant. */
	is(other: unknown): boolean {
		if (
			!(other instanceof Model) ||
			!this.#exists ||
			!other.#exists ||
			this.#binding.definition !== other.#binding.definition
		) {
			return false;
		}

		const left = getBindingPorts(this.#binding);

		const right = getBindingPorts(other.#binding);

		const id = this.#originalAttributes[this.#binding.table.primaryKey];

		return (
			id !== undefined &&
			id !== null &&
			left.app === right.app &&
			left.pool === right.pool &&
			isDeepStrictEqual(left.tenant, right.tenant) &&
			isDeepStrictEqual(id, other.#originalAttributes[other.#binding.table.primaryKey])
		);
	}

	/** Compare pending edits with the persisted snapshot, including nested values. */
	isDirty(...columns: (keyof TEntity & string)[]): boolean {
		const dirty = this.#exists
			? changedAttributes(this.#attributes, this.#originalAttributes)
			: this.#attributes;

		return columns.length
			? columns.some((key) => Object.hasOwn(dirty, key))
			: Object.keys(dirty).length > 0;
	}

	/** Inspect the last accepted write without retaining previous values. */
	wasChanged(...columns: (keyof TEntity & string)[]): boolean {
		const written = this.#lastWrite ?? [];

		return columns.length ? columns.some((key) => written.includes(key)) : written.length > 0;
	}

	/** Fetch a separate instance under the current binding and scopes. */
	fresh(): Promise<this | null>;
	async fresh(): Promise<Model<TEntity, PrimaryKey> | null> {
		getBindingPorts(this.#follow()).assertActive();

		return this.#exists ? modelFacade(this).find(persistedModelKey(this.#port())) : null;
	}

	/** Copy assignable public columns into a new unsaved model in the same binding. */
	replicate(...except: (keyof TEntity & string)[]): this;
	replicate(...except: (keyof TEntity & string)[]): Model<TEntity, PrimaryKey> {
		this.#follow();

		return replicateModel(this, this.#attributes, this.#hiddenOverrides, except);
	}

	/** Timestamp a clean, persisted model without accidentally flushing pending edits. */
	touch(): Promise<this> {
		return this.#mutateSnapshot(undefined, (attributes) => {
			const port = this.#port();

			const id = persistedModelKey(port);

			if (
				!modelFacade(this).$timestamps ||
				!this.#binding.table.columns.some((column) => column === 'updated_at')
			) {
				throw new Error('touch requires timestamps and an updated_at column.');
			}

			if (this.isDirty()) {
				throw new Error('Save or discard pending edits before calling touch.');
			}

			this.#attributes = attributes;

			return saveModel(this, port, id, true);
		});
	}

	/** Reload the scoped row, discard local edits and invalidate loaded relations. */
	refresh(): Promise<this> {
		return this.#mutateSnapshot(undefined, async () => {
			await refreshModel(this, this.#port());
			this.#lastWrite = undefined;

			const previous = this.#loadedRelations;

			const cleared = {};

			getBindingPorts(this.#binding).registerRestore(() => {
				if (this.#loadedRelations === cleared) {
					this.#loadedRelations = previous;
				}

				return undefined;
			});
			this.#loadedRelations = cleared;

			return this;
		});
	}

	/** Add to the database's current value and run this model's update observers. */
	increment(column: Exclude<NumericColumn<TEntity>, PrimaryKey>, amount = 1): Promise<this> {
		return this.#mutateSnapshot([column, amount] as const, (attributes, _id, [column, amount]) => {
			this.#attributes = attributes;

			return incrementModel(this, this.#port(), column, amount);
		});
	}

	delete(): Promise<boolean> {
		return this.#mutateSnapshot(undefined, (_attributes, id) =>
			deleteModel(this, this.#port(), id),
		);
	}

	forceDelete(): Promise<boolean> {
		return this.#mutateSnapshot(undefined, (_attributes, id) =>
			forceDeleteModel(this, this.#port(), id),
		);
	}

	restore(): Promise<this | null> {
		return this.#mutateSnapshot(undefined, (_attributes, id) =>
			restoreModel(this, this.#port(), id),
		);
	}

	loadHasMany<
		TChild extends object,
		LocalKey extends keyof TEntity & string,
		ForeignKey extends keyof TChild & string,
		Alias extends string,
		ChildKey extends keyof TChild & string = keyof TChild & string,
	>(
		as: Alias,
		relation: HasManyRelation<TEntity, TChild, LocalKey, ForeignKey>,
		childTable: TableQuery<TChild, ChildKey>,
		options: Omit<QueryOptions<TChild>, 'where'> = {},
	): Promise<this & Record<Alias, TChild[]>> {
		this.#hold();

		return loadHasManyInto(this, this.#port(), as, relation, childTable, options);
	}

	loadHasOne<
		TChild extends object,
		LocalKey extends keyof TEntity & string,
		ForeignKey extends keyof TChild & string,
		Alias extends string,
		ChildKey extends keyof TChild & string = keyof TChild & string,
	>(
		as: Alias,
		relation: HasOneRelation<TEntity, TChild, LocalKey, ForeignKey>,
		childTable: TableQuery<TChild, ChildKey>,
		options: Omit<QueryOptions<TChild>, 'where'> = {},
	): Promise<this & Record<Alias, TChild | undefined>> {
		this.#hold();

		return loadHasOneInto(this, this.#port(), as, relation, childTable, options);
	}

	loadBelongsTo<
		TParent extends object,
		ForeignKey extends keyof TEntity & string,
		OwnerKey extends keyof TParent & string,
		Alias extends string,
	>(
		as: Alias,
		relation: BelongsToRelation<TEntity, TParent, ForeignKey, OwnerKey>,
		parentTable: TableQuery<TParent, OwnerKey>,
		options: Omit<QueryOptions<TParent>, 'where'> = {},
	): Promise<this & Record<Alias, TParent | undefined>> {
		this.#hold();

		return loadBelongsToInto(this, this.#port(), as, relation, parentTable, options);
	}

	loadBelongsToMany<
		TRelated extends object,
		Pivot extends object,
		ParentKey extends keyof TEntity & string,
		RelatedKey extends keyof TRelated & string,
		ForeignPivotKey extends keyof Pivot & string,
		RelatedPivotKey extends keyof Pivot & string,
		Alias extends string,
	>(
		as: Alias,
		relation: BelongsToManyRelation<
			TEntity,
			TRelated,
			Pivot,
			ParentKey,
			RelatedKey,
			ForeignPivotKey,
			RelatedPivotKey
		>,
		relatedTable: TableQuery<TRelated, RelatedKey>,
		options: Omit<QueryOptions<TRelated>, 'where'> = {},
	): Promise<this & Record<Alias, TRelated[]>> {
		this.#hold();

		return loadBelongsToManyInto(this, this.#port(), as, relation, relatedTable, options);
	}

	hasMany<C extends AnyModelClass>(
		related: C | (() => C),
		foreignKey?: keyof ClassModelRow<C> & string,
		localKey?: PrimaryKey,
	): ModelRelation<
		HasManyRelationQuery<TEntity, PrimaryKey, ClassModelRow<C>, ClassModelKey<C>>,
		ClassModelInstance<C>
	>;
	hasMany<
		TRelated extends object,
		RelatedKey extends keyof TRelated & string,
		M extends Model<TRelated, RelatedKey>,
	>(
		related: RelatedRef<TRelated, RelatedKey, M>,
		foreignKey?: keyof TRelated & string,
		localKey?: PrimaryKey,
	): HasManyRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>;
	hasMany<
		TRelated extends object,
		RelatedKey extends keyof TRelated & string,
		M extends Model<TRelated, RelatedKey>,
	>(
		related: RelatedRef<TRelated, RelatedKey, M>,
		foreignKey?: keyof TRelated & string,
		localKey?: PrimaryKey,
	):
		| HasManyRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>
		| ModelRelation<HasManyRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>, M> {
		return buildHasMany(this, this.#follow().table, related, foreignKey, localKey);
	}

	hasOne<C extends AnyModelClass>(
		related: C | (() => C),
		foreignKey?: keyof ClassModelRow<C> & string,
		localKey?: PrimaryKey,
	): ModelRelation<
		HasOneRelationQuery<TEntity, PrimaryKey, ClassModelRow<C>, ClassModelKey<C>>,
		ClassModelInstance<C>
	>;
	hasOne<
		TRelated extends object,
		RelatedKey extends keyof TRelated & string,
		M extends Model<TRelated, RelatedKey>,
	>(
		related: RelatedRef<TRelated, RelatedKey, M>,
		foreignKey?: keyof TRelated & string,
		localKey?: PrimaryKey,
	): HasOneRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>;
	hasOne<
		TRelated extends object,
		RelatedKey extends keyof TRelated & string,
		M extends Model<TRelated, RelatedKey>,
	>(
		related: RelatedRef<TRelated, RelatedKey, M>,
		foreignKey?: keyof TRelated & string,
		localKey?: PrimaryKey,
	):
		| HasOneRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>
		| ModelRelation<HasOneRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>, M> {
		return buildHasOne(this, this.#follow().table, related, foreignKey, localKey);
	}

	belongsTo<C extends AnyModelClass>(
		related: C | (() => C),
		foreignKey?: keyof TEntity & string,
		ownerKey?: ClassModelKey<C>,
	): ModelRelation<
		BelongsToRelationQuery<TEntity, PrimaryKey, ClassModelRow<C>, ClassModelKey<C>>,
		ClassModelInstance<C>
	>;
	belongsTo<
		TRelated extends object,
		RelatedKey extends keyof TRelated & string,
		M extends Model<TRelated, RelatedKey>,
	>(
		related: RelatedRef<TRelated, RelatedKey, M>,
		foreignKey?: keyof TEntity & string,
		ownerKey?: RelatedKey,
	): BelongsToRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>;
	belongsTo<
		TRelated extends object,
		RelatedKey extends keyof TRelated & string,
		M extends Model<TRelated, RelatedKey>,
	>(
		related: RelatedRef<TRelated, RelatedKey, M>,
		foreignKey?: keyof TEntity & string,
		ownerKey?: RelatedKey,
	):
		| BelongsToRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>
		| ModelRelation<BelongsToRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>, M> {
		this.#follow();

		return buildBelongsTo(this, related, foreignKey, ownerKey);
	}

	hasManyThrough<
		C extends AnyModelClass,
		TThrough extends object,
		ThroughKey extends keyof TThrough & string,
		ThroughM extends Model<TThrough, ThroughKey>,
	>(
		related: C | (() => C),
		through: RelatedRef<TThrough, ThroughKey, ThroughM>,
		firstKey?: string,
		secondKey?: keyof ClassModelRow<C> & string,
		localKey?: PrimaryKey,
		secondLocalKey?: ThroughKey,
	): ModelRelation<
		HasManyThroughRelationQuery<TEntity, PrimaryKey, ClassModelRow<C>, ClassModelKey<C>>,
		ClassModelInstance<C>
	>;
	hasManyThrough<
		TRelated extends object,
		TThrough extends object,
		RelatedKey extends keyof TRelated & string,
		ThroughKey extends keyof TThrough & string,
		M extends Model<TRelated, RelatedKey>,
		ThroughM extends Model<TThrough, ThroughKey>,
	>(
		related: RelatedRef<TRelated, RelatedKey, M>,
		through: RelatedRef<TThrough, ThroughKey, ThroughM>,
		firstKey?: string,
		secondKey?: keyof TRelated & string,
		localKey?: PrimaryKey,
		secondLocalKey?: ThroughKey,
	): HasManyThroughRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>;
	hasManyThrough<
		TRelated extends object,
		TThrough extends object,
		RelatedKey extends keyof TRelated & string,
		ThroughKey extends keyof TThrough & string,
		M extends Model<TRelated, RelatedKey>,
		ThroughM extends Model<TThrough, ThroughKey>,
	>(
		related: RelatedRef<TRelated, RelatedKey, M>,
		through: RelatedRef<TThrough, ThroughKey, ThroughM>,
		firstKey?: string,
		secondKey?: keyof TRelated & string,
		localKey?: PrimaryKey,
		secondLocalKey?: ThroughKey,
	):
		| HasManyThroughRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>
		| ModelRelation<HasManyThroughRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>, M> {
		return buildHasManyThrough(
			this,
			this.#follow().table,
			related,
			through,
			firstKey,
			secondKey,
			localKey,
			secondLocalKey,
		);
	}

	belongsToMany<C extends AnyModelClass, Pivot extends object = Record<string, unknown>>(
		related: C | (() => C),
		pivotTable?: string,
		foreignPivotKey?: keyof Pivot & string,
		relatedPivotKey?: keyof Pivot & string,
	): ModelRelation<
		BelongsToManyRelationQuery<TEntity, PrimaryKey, ClassModelRow<C>, ClassModelKey<C>, Pivot>,
		ClassModelInstance<C>
	>;
	belongsToMany<
		TRelated extends object,
		RelatedKey extends keyof TRelated & string,
		Pivot extends object = Record<string, unknown>,
		M extends Model<TRelated, RelatedKey> = Model<TRelated, RelatedKey>,
	>(
		related: RelatedRef<TRelated, RelatedKey, M>,
		pivotTable?: string,
		foreignPivotKey?: keyof Pivot & string,
		relatedPivotKey?: keyof Pivot & string,
	): BelongsToManyRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey, Pivot>;
	belongsToMany<
		TRelated extends object,
		RelatedKey extends keyof TRelated & string,
		Pivot extends object = Record<string, unknown>,
		M extends Model<TRelated, RelatedKey> = Model<TRelated, RelatedKey>,
	>(
		related: RelatedRef<TRelated, RelatedKey, M>,
		pivotTable?: string,
		foreignPivotKey?: keyof Pivot & string,
		relatedPivotKey?: keyof Pivot & string,
	):
		| BelongsToManyRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey, Pivot>
		| ModelRelation<
				BelongsToManyRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey, Pivot>,
				M
		  > {
		return buildBelongsToMany(
			this,
			this.#follow().table,
			related,
			pivotTable,
			foreignPivotKey,
			relatedPivotKey,
		);
	}

	morphMany<C extends AnyModelClass>(
		related: C | (() => C),
		morphName: string,
		typeKey?: keyof ClassModelRow<C> & string,
		idKey?: keyof ClassModelRow<C> & string,
		morphType?: string,
	): ModelRelation<
		MorphManyRelationQuery<TEntity, PrimaryKey, ClassModelRow<C>, ClassModelKey<C>>,
		ClassModelInstance<C>
	>;
	morphMany<
		TRelated extends object,
		RelatedKey extends keyof TRelated & string,
		M extends Model<TRelated, RelatedKey>,
	>(
		related: RelatedRef<TRelated, RelatedKey, M>,
		morphName: string,
		typeKey?: keyof TRelated & string,
		idKey?: keyof TRelated & string,
		morphType?: string,
	): MorphManyRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>;
	morphMany<
		TRelated extends object,
		RelatedKey extends keyof TRelated & string,
		M extends Model<TRelated, RelatedKey>,
	>(
		related: RelatedRef<TRelated, RelatedKey, M>,
		morphName: string,
		typeKey?: keyof TRelated & string,
		idKey?: keyof TRelated & string,
		morphType?: string,
	):
		| MorphManyRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>
		| ModelRelation<MorphManyRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>, M> {
		return buildMorphMany(
			this,
			this.#follow().table,
			related,
			morphName,
			typeKey,
			idKey,
			morphType,
		);
	}

	morphOne<C extends AnyModelClass>(
		related: C | (() => C),
		morphName: string,
		typeKey?: keyof ClassModelRow<C> & string,
		idKey?: keyof ClassModelRow<C> & string,
		morphType?: string,
	): ModelRelation<
		MorphOneRelationQuery<TEntity, PrimaryKey, ClassModelRow<C>, ClassModelKey<C>>,
		ClassModelInstance<C>
	>;
	morphOne<
		TRelated extends object,
		RelatedKey extends keyof TRelated & string,
		M extends Model<TRelated, RelatedKey>,
	>(
		related: RelatedRef<TRelated, RelatedKey, M>,
		morphName: string,
		typeKey?: keyof TRelated & string,
		idKey?: keyof TRelated & string,
		morphType?: string,
	): MorphOneRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>;
	morphOne<
		TRelated extends object,
		RelatedKey extends keyof TRelated & string,
		M extends Model<TRelated, RelatedKey>,
	>(
		related: RelatedRef<TRelated, RelatedKey, M>,
		morphName: string,
		typeKey?: keyof TRelated & string,
		idKey?: keyof TRelated & string,
		morphType?: string,
	):
		| MorphOneRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>
		| ModelRelation<MorphOneRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey>, M> {
		return buildMorphOne(this, this.#follow().table, related, morphName, typeKey, idKey, morphType);
	}

	morphTo(
		relatedByType: Record<
			string,
			AnyModelDefinition | AnyModelClass | string | (() => AnyModelDefinition | AnyModelClass)
		>,
		morphName: string,
		typeKey?: keyof TEntity & string,
		idKey?: keyof TEntity & string,
	): MorphToRelationQuery<TEntity, PrimaryKey> {
		this.#follow();

		return buildMorphTo(this, relatedByType, morphName, typeKey, idKey);
	}

	load(...names: ModelRelationInput<this>[]): Promise<this> {
		this.#hold();

		return loadRelations(this, this.#port(), names);
	}

	loadMissing(...names: ModelRelationInput<this>[]): Promise<this> {
		this.#hold();

		return loadRelations(this, this.#port(), names, true);
	}

	loaded<Name extends ModelRelationName<this>>(
		name: Name,
	): LoadedModelRelation<this, Name> | undefined;
	loaded<T = never>(name: [T] extends [never] ? never : string): T | undefined;
	loaded(name: string): unknown {
		return this.#loadedRelations[name];
	}

	setLoaded(name: string, value: unknown): this {
		this.#hold();
		getBindingPorts(this.#binding).assertEditable(this);
		this.#loadedRelations[name] = value;

		return this;
	}

	set<K extends keyof TEntity>(key: K, value: TEntity[K]): this {
		getBindingPorts(this.#follow()).assertEditable(this);
		this.#attributes[key] = value;

		return this;
	}

	fill(values: ModelWriteValues<TEntity>): this {
		getBindingPorts(this.#follow()).assertEditable(this);
		const facade = modelFacade(this);

		const accepted = filterMassAssignable(facade.$fillable, facade.$guarded, values);

		Object.assign(this.#attributes, hydrateDates(accepted, facade.$casts));

		return this;
	}

	mergeAttributes(patch: Partial<TEntity>): this {
		getBindingPorts(this.#follow()).assertEditable(this);
		Object.assign(this.attributes, patch);

		return this;
	}
}

export { modelEffects } from './definitions';
export { getModelBinding, saveRelatedModel } from './modelAccess.ts';
export type {
	AnyModelClass,
	AuthoredModelClass,
	ClassModelInstance,
	ClassModelKey,
	ClassModelRow,
	InferModelFields,
	ModelClassOptions,
	ModelColumn,
	ModelField,
	ModelFields,
	ModelFieldType,
} from './modelAuthoring';
export {
	defineAccountModel,
	encrypted,
	field,
	isModelClass,
	modelColumns,
	modelFieldKind,
	modelTable,
} from './modelAuthoring';
export { defineModel } from './modelDeclaration.ts';
export { BoundModelFacade, createBoundModel, modelFacade, modelStatics } from './modelFacade.ts';
export { runObservers } from './modelObservers.ts';
export type { RelatedRef } from './modelRelationTypes';
export { BelongsToRelationQuery } from './relations/belongsTo.ts';
export { BelongsToManyRelationQuery } from './relations/belongsToMany.ts';
export { HasManyRelationQuery } from './relations/hasMany.ts';
export { HasManyThroughRelationQuery } from './relations/hasManyThrough.ts';
export { HasOneRelationQuery } from './relations/hasOne.ts';
export { MorphManyRelationQuery } from './relations/morphMany.ts';
export { MorphOneRelationQuery } from './relations/morphOne.ts';
export { MorphToRelationQuery } from './relations/morphTo.ts';
export type { CastType, ModelAttributes, ModelProjection, ModelQueryResult };
export { applyCasts, dehydrateValue, filterMassAssignable, hydrateValue, Model, ModelQuery };

export type { QueryExpression, QueryJsonValue };
export { escapeLike, op };
