import { isDeepStrictEqual } from 'node:util';

import type { KeysetOptions } from '../pagination/index.ts';

import type { BoundModel, ModelBinding, ModelDefinition, ModelState } from './definitions';
import { isUniqueConstraintError, QueryInputError, RecordNotFoundError } from './errors';
import { Model } from './model.ts';
import { followModel, getModelBinding, inspectModelState } from './modelAccess.ts';
import {
	applyCasts,
	filterMassAssignable,
	hydrateDates,
	type LoadedAttributes,
	type ModelCasts,
	snapshotAttributes,
} from './modelAttributes.ts';
import type { AuthoredModelClass } from './modelAuthoring';
import { createOwnedModel, insertOwnedModels } from './modelPersistence.ts';
import {
	type AnyModel,
	type ModelAttributes,
	type ModelIdentifier,
	ModelQuery,
	primaryKeyWhere,
	type RelationNameInput,
	snapshotModelQuery,
	tablePlan,
} from './modelQuery.ts';
import type {
	ModelRelationFor,
	ModelRelationInput,
	ModelRelationName,
	RelatedRef,
} from './modelRelationTypes';
import {
	delegateOrmTerminal,
	getBindingPorts,
	ormTerminalRun,
	type Session,
	withHydrationState,
} from './ormInternal';
import { assertWriteData, isDatabaseScalar } from './queryExpression.ts';
import { snapshotQueryPlan } from './queryPlanSnapshot.ts';
import { assertWhereObject } from './queryWhere.ts';
import type { RelatedModelClass } from './relations/shared.ts';
import { TableQuery } from './tableQuery.ts';
import type { ModelMatch, ModelWhere, ModelWriteValues, QueryWhere } from './types.ts';

/*
 * The static/query facade bound to one model definition: attribute metadata, hydration,
 * scoping, and the query/terminal statics (find, where, chunk, firstOrCreate, ...).
 */

function resolveRelated<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TRelated extends object,
	RelatedKey extends keyof TRelated & string,
	M extends Model<TRelated, RelatedKey>,
>(
	owner: Model<TEntity, PrimaryKey>,
	related: RelatedRef<TRelated, RelatedKey, M>,
): RelatedModelClass<TRelated, RelatedKey> {
	return modelFacade(owner).resolveRelated(related);
}

/** The only callable RelatedRef members are authored classes (Model subclasses) and thunks. */
function isLazyRelatedRef<
	A extends object,
	B extends keyof A & string,
	Related extends Model<A, B>,
>(
	reference: RelatedRef<A, B, Related>,
): reference is () => ModelDefinition<A, B, Related> | AuthoredModelClass<A, B, Related> {
	return typeof reference === 'function' && !(reference.prototype instanceof Model);
}

function morphClassOf<R extends object, K extends keyof R & string>(model: Model<R, K>): string {
	return modelFacade(model).name;
}

/**
 * The query/terminal statics run with `this` bound to a facade, and ModelQuery keeps the facade it
 * was built from as `object`. The class check is real; row and key types are erased to the
 * `Record<string, unknown>` view because one implementation serves every bound model.
 */
function modelStatics<R extends object, K extends keyof R & string, M extends Model<R, K>>(
	model: BoundModel<R, K, M>,
): BoundModelFacade<R, K, M>;
function modelStatics(model: object): BoundModelFacade<Record<string, unknown>, 'id', AnyModel>;
function modelStatics(model: object): object {
	if (!(model instanceof BoundModelFacade)) {
		throw new TypeError('Expected a bound model facade.');
	}

	return model;
}

function modelFacade<R extends object, K extends keyof R & string>(
	entity: Model<R, K>,
): BoundModelFacade<R, K, Model<R, K>> {
	return new BoundModelFacade(getModelBinding(entity));
}

function assertCreationInput(
	{ match, values }: { match: ModelMatch<Record<string, unknown>>; values: object },
	columns: readonly string[],
): void {
	assertWhereObject(match);
	assertWriteData(values);

	const keys = Reflect.ownKeys(match);

	if (!keys.length) {
		throw new QueryInputError('Matching requires at least one model column.');
	}

	for (const column of keys) {
		if (typeof column !== 'string' || !columns.includes(column)) {
			throw new QueryInputError(`Match key must be a model column: ${String(column)}.`);
		}

		if (!isDatabaseScalar(match[column])) {
			throw new QueryInputError(`Match value for ${column} must be a scalar for direct equality.`);
		}
	}
}

class BoundModelFacade<R extends object, K extends keyof R & string, M extends Model<R, K>> {
	declare readonly prototype: M;
	readonly #binding: ModelBinding<R, K>;
	constructor(binding: ModelBinding<R, K>) {
		this.#binding = binding;
	}
	get binding(): ModelBinding<R, K> {
		return this.#binding;
	}
	get definition(): ModelDefinition<R, K, M> {
		const definition = getBindingPorts(this.binding).modelDefinition;

		if (!definition) {
			throw new TypeError('A model requires a registered definition.');
		}

		// Existential recovery: the ports carry the binding's own model definition with its
		// type parameters erased; the facade was created for exactly that definition.
		return definition as ModelDefinition<R, K, M>;
	}
	/**
	 * The binding's prepared model constructor. Ports are typed per row (`R`/`K`) only, so they
	 * return `Model<R, K>`; the registry prepares this facade's binding from exactly the
	 * definition that constructs `M` (the same invariant as {@link definition}), so every
	 * construction through this facade recovers `M` here and nowhere else.
	 */
	#preparedConstructor(): (state: ModelState<R>, source: Model<R, K> | undefined) => M {
		const { construct } = getBindingPorts(this.binding);

		if (!construct) {
			throw new TypeError('A model requires a prepared constructor.');
		}

		return (state, source) => construct(state, source) as M;
	}
	get name(): string {
		return this.definition.name;
	}
	get $fillable(): readonly string[] | undefined {
		return this.definition.attributes.fillable;
	}
	get $guarded(): readonly string[] | true | undefined {
		return this.definition.attributes.guarded;
	}
	get $casts(): ModelCasts {
		return this.definition.attributes.casts ?? {};
	}
	get $timestamps(): boolean {
		return this.definition.attributes.timestamps ?? true;
	}
	get $hidden(): readonly string[] | undefined {
		return this.definition.attributes.hidden;
	}
	get $visible(): readonly string[] | undefined {
		return this.definition.attributes.visible;
	}
	get $appends(): readonly string[] | undefined {
		return this.definition.attributes.appends;
	}
	on(session: Session): BoundModelFacade<R, K, M> {
		return modelStatics(session.model(this.definition));
	}
	scopeQuery(): TableQuery<R, K> {
		const ports = getBindingPorts(this.binding);

		let scoped = new TableQuery(this.binding);

		for (const scope of ports.scopes) {
			scoped = scope(scoped).protectWhere();
		}

		return scoped;
	}
	hydrateAttributes<A extends object>(values: A): A {
		// A partial attribute record widens to the erased record applyCasts transforms; the
		// result carries A's declared (hydrated) value types, which only the casts establish.
		const raw: Partial<A> = values;

		return applyCasts(raw, this.$casts, 'hydrate') as A;
	}
	dehydrateAttributes(values: LoadedAttributes): Promise<LoadedAttributes> {
		let captured: LoadedAttributes;

		try {
			getBindingPorts(this.binding).assertActive();
			assertWriteData(values);
			captured = snapshotAttributes(values);
		} catch (error) {
			return this.binding.run(() => {
				throw error;
			});
		}

		return this.binding.run(async () => {
			const cast = await applyCasts(captured, this.$casts, 'dehydrate');

			const hook = getBindingPorts(this.binding).dehydrate;

			// Capture already owns every nested value. Only user hooks can retain one.
			if (!hook) {
				return cast;
			}

			const written = await hook(snapshotAttributes(cast) as Readonly<Partial<R>>);

			return snapshotAttributes<LoadedAttributes>(written);
		});
	}
	hydrate(values: Partial<R>, exists = true): M {
		getBindingPorts(this.binding).assertActive();
		const construct = this.#preparedConstructor();

		const attributes = this.hydrateAttributes(snapshotAttributes(values));

		const state: ModelState<R> = {
			attributes,
			original: snapshotAttributes(attributes),
			exists,
			hidden: [],
			visible: undefined,
			appends: [],
		};

		return withHydrationState(state, () => construct(state, undefined));
	}
	newRecord(values: Partial<R>): M {
		getBindingPorts(this.binding).assertActive();
		assertWriteData(values);
		const attributes = filterMassAssignable(this.$fillable, this.$guarded, values);

		return this.hydrate(hydrateDates(attributes, this.$casts), false);
	}
	bind(source: NoInfer<M>): M {
		const sourceBinding = followModel(source);

		const from = getBindingPorts(sourceBinding);

		const target = getBindingPorts(this.binding);

		if (
			from.app !== target.app ||
			from.pool !== target.pool ||
			sourceBinding.definition !== this.binding.definition ||
			!isDeepStrictEqual(from.tenant, target.tenant)
		) {
			throw new TypeError('Model binding authority mismatch.');
		}

		from.assertBindable(source);
		target.assertActive();

		const state = inspectModelState(source);

		return withHydrationState(state, () => this.#preparedConstructor()(state, source));
	}
	resolveRelated<A extends object, B extends keyof A & string, Related extends Model<A, B>>(
		reference: RelatedRef<A, B, Related>,
	): RelatedModelClass<A, B> {
		const definition = isLazyRelatedRef(reference) ? reference() : reference;

		return modelStatics(getBindingPorts(this.binding).model(definition));
	}
	private terminal<V, A>(
		work: (facade: BoundModelFacade<R, K, M>, input: A, query: ModelQuery<M>) => Promise<V>,
		input: A,
	): Promise<V> {
		const run = ormTerminalRun(this, this.binding.run, getBindingPorts(this.binding).assertActive);

		let captured: A;

		let query: ModelQuery<M>;

		try {
			getBindingPorts(this.binding).assertActive();
			captured = snapshotQueryPlan(input);
			query = snapshotModelQuery(this.query());
		} catch (error) {
			return run(() => {
				throw error;
			});
		}

		return run(() => work(this, captured, query));
	}
	createOwned(values: Partial<R>, forced: Partial<R> = {}): Promise<M> {
		return createOwnedModel(this, values, forced);
	}
	private createForRace(values: Partial<R>): Promise<M> {
		return createOwnedModel(this, values, {}, true);
	}
	query<TModel extends object>(this: { prototype: TModel }): ModelQuery<TModel>;
	query(this: object): ModelQuery {
		return new ModelQuery(this, modelStatics(this).scopeQuery());
	}

	newFromRecord<TModel extends object>(
		this: { prototype: TModel },
		record: NoInfer<ModelWriteValues<ModelAttributes<TModel>>>,
		exists: false,
	): TModel;
	newFromRecord<TModel extends object>(
		this: { prototype: TModel },
		record: NoInfer<ModelAttributes<TModel>>,
		exists?: boolean,
	): TModel;
	newFromRecord(this: object, record: Record<string, unknown>, exists = true): AnyModel {
		return exists ? modelStatics(this).hydrate(record) : modelStatics(this).newRecord(record);
	}

	/** Trusted SQL/driver/partial-record hydration. Callers own shape and completeness. */
	newFromTrustedRecord<TModel extends object>(
		this: { prototype: TModel },
		record: object,
		exists?: boolean,
	): TModel;
	newFromTrustedRecord(this: object, record: Record<string, unknown>, exists = true): AnyModel {
		return modelStatics(this).hydrate(record, exists);
	}

	create<TModel extends object>(
		this: { prototype: TModel },
		attributes: NoInfer<ModelWriteValues<ModelAttributes<TModel>>>,
		forced?: NoInfer<ModelWriteValues<ModelAttributes<TModel>>>,
	): Promise<TModel>;
	create(
		this: object,
		attributes: Record<string, unknown>,
		forced: Record<string, unknown> = {},
	): Promise<AnyModel> {
		const facade = modelStatics(this);

		return facade.createOwned(attributes, forced);
	}

	/** Insert model attributes as one atomic batch, without per-row observers or effects. */
	insertMany<TModel extends object>(
		this: { prototype: TModel },
		values: readonly NoInfer<ModelWriteValues<ModelAttributes<TModel>>>[],
	): Promise<number>;
	insertMany(this: object, values: readonly Record<string, unknown>[]): Promise<number> {
		return insertOwnedModels(modelStatics(this), values);
	}

	with<TModel extends object>(
		this: { prototype: TModel },
		...relations: ModelRelationInput<TModel>[]
	): ModelQuery<TModel>;
	with(this: object, ...relations: RelationNameInput[]): ModelQuery {
		return modelStatics(this)
			.query()
			.with(...relations);
	}

	withTrashed<TModel extends object>(this: { prototype: TModel }): ModelQuery<TModel>;
	withTrashed(this: object): ModelQuery {
		return modelStatics(this).query().withTrashed();
	}

	onlyTrashed<TModel extends object>(this: { prototype: TModel }): ModelQuery<TModel>;
	onlyTrashed(this: object): ModelQuery {
		return modelStatics(this).query().onlyTrashed();
	}

	chunk<TModel extends object>(
		this: { prototype: TModel },
		count: number,
		// biome-ignore lint/suspicious/noConfusingVoidType: Existing chunk callbacks may return no value.
		callback: (models: TModel[]) => Promise<boolean | void>,
	): Promise<void>;
	chunk(
		this: object,
		count: number,
		// biome-ignore lint/suspicious/noConfusingVoidType: Existing chunk callbacks may return no value.
		callback: (models: Array<Model<Record<string, unknown>, 'id'>>) => Promise<boolean | void>,
	): Promise<void> {
		return modelStatics(this).terminal(
			async (facade, input, capturedQuery) => {
				await tablePlan(capturedQuery).chunk(input.count, async (rows) => {
					return await input.callback(rows.map((row) => facade.newFromRecord(row, true)));
				});
			},
			{ count, callback },
		);
	}

	keysetPaginate<TModel extends object>(
		this: { prototype: TModel },
		options: KeysetOptions<ModelAttributes<TModel>>,
	) {
		const query = BoundModelFacade.prototype.query<TModel>;

		return query.call(this).keysetPaginate(options);
	}

	cursorPaginate<TModel extends object>(
		this: { prototype: TModel },
		options: { perPage: number; cursor?: unknown },
	): Promise<{
		data: TModel[];
		meta: { per_page: number; next_cursor: unknown; current_cursor: unknown; has_more: boolean };
	}>;
	cursorPaginate(
		this: object,
		options: { perPage: number; cursor?: unknown },
	): Promise<{
		data: Array<Model<Record<string, unknown>, 'id'>>;
		meta: { per_page: number; next_cursor: unknown; current_cursor: unknown; has_more: boolean };
	}> {
		return modelStatics(this).terminal(
			async (facade, input, capturedQuery) => {
				const page = await tablePlan(capturedQuery).cursorPaginate({
					perPage: input.options.perPage,
					cursor: input.options.cursor,
				});

				return {
					data: page.data.map((row) => facade.newFromRecord(row, true)),
					meta: page.meta,
				};
			},
			{ options },
		);
	}

	whereHas<TModel extends object, Name extends ModelRelationName<TModel>>(
		this: { prototype: TModel },
		name: Name,
		constrain?: (query: ModelRelationFor<TModel, Name>) => void,
	): ModelQuery<TModel>;
	whereHas(this: object, name: string, constrain?: (query: never) => void): ModelQuery {
		return modelStatics(this)
			.query()
			.whereHas(name, constrain && ((query) => Reflect.apply(constrain, undefined, [query])));
	}

	has<TModel extends object>(
		this: { prototype: TModel },
		name: ModelRelationName<TModel>,
	): ModelQuery<TModel>;
	has(this: object, name: string): ModelQuery {
		return modelStatics(this).query().has(name);
	}

	doesntHave<TModel extends object>(
		this: { prototype: TModel },
		name: ModelRelationName<TModel>,
	): ModelQuery<TModel>;
	doesntHave(this: object, name: string): ModelQuery {
		return modelStatics(this).query().doesntHave(name);
	}

	whereDoesntHave<TModel extends object, Name extends ModelRelationName<TModel>>(
		this: { prototype: TModel },
		name: Name,
		constrain?: (query: ModelRelationFor<TModel, Name>) => void,
	): ModelQuery<TModel>;
	whereDoesntHave(this: object, name: string, constrain?: (query: never) => void): ModelQuery {
		return modelStatics(this)
			.query()
			.whereDoesntHave(
				name,
				constrain && ((query) => Reflect.apply(constrain, undefined, [query])),
			);
	}

	find<TModel extends object>(
		this: { prototype: TModel },
		id: NoInfer<ModelIdentifier<TModel>>,
	): Promise<TModel | null>;
	find(this: object, id: unknown): Promise<Model<Record<string, unknown>, 'id'> | null> {
		return modelStatics(this).terminal(
			async (facade, input, capturedQuery) => {
				const primaryKey = facade.binding.table.primaryKey;

				capturedQuery.where(primaryKeyWhere(primaryKey, input.id));

				return delegateOrmTerminal(capturedQuery, capturedQuery.first, ModelQuery.prototype.first);
			},
			{ id },
		);
	}

	findOrFail<TModel extends object>(
		this: { prototype: TModel },
		id: NoInfer<ModelIdentifier<TModel>>,
		errorFactory?: (id: unknown) => Error,
	): Promise<TModel>;
	findOrFail(
		this: object,
		id: unknown,
		errorFactory?: (id: unknown) => Error,
	): Promise<Model<Record<string, unknown>, 'id'>> {
		return modelStatics(this).terminal(
			async (facade, input, capturedQuery) => {
				const model = await delegateOrmTerminal(
					capturedQuery,
					capturedQuery.find,
					ModelQuery.prototype.find,
					input.id,
				);

				if (model) {
					return model;
				}

				throw (
					input.errorFactory?.(input.id) ??
					new RecordNotFoundError({
						model: facade.name,
						id: String(input.id),
					})
				);
			},
			{ id, errorFactory },
		);
	}

	all<TModel extends object>(this: { prototype: TModel }): Promise<TModel[]>;
	all(this: object, ...extra: unknown[]): Promise<Array<Model<Record<string, unknown>, 'id'>>> {
		if (extra.length > 0) {
			return Promise.reject(
				new QueryInputError('all() takes no arguments. Use the query builder for query options.'),
			);
		}

		return modelStatics(this).terminal(async (_facade, _input, query) => {
			return delegateOrmTerminal(query, query.get, ModelQuery.prototype.get);
		}, {});
	}

	where<TModel extends object>(
		this: { prototype: TModel },
		where: NoInfer<ModelWhere<ModelAttributes<TModel>>>,
	): ModelQuery<TModel>;
	where(this: object, where: QueryWhere<object>): ModelQuery {
		return modelStatics(this).query().where(where);
	}

	count(this: object): Promise<number> {
		return modelStatics(this).terminal(async (_facade, _input, capturedQuery) => {
			return delegateOrmTerminal(capturedQuery, capturedQuery.count, ModelQuery.prototype.count);
		}, {});
	}

	pluck(this: object, column: string): Promise<unknown[]>;
	pluck(this: object, column: string, keyBy: string): Promise<Map<unknown, unknown>>;
	pluck(this: object, column: string, keyBy?: string): Promise<unknown[] | Map<unknown, unknown>> {
		const query = modelStatics(this).query();

		return keyBy === undefined ? query.pluck(column) : query.pluck(column, keyBy);
	}

	value(this: object, column: string): Promise<unknown> {
		return modelStatics(this).query().value(column);
	}

	firstWhere<TModel extends object>(
		this: { prototype: TModel },
		where: NoInfer<ModelWhere<ModelAttributes<TModel>>>,
	): Promise<TModel | null>;
	firstWhere(
		this: object,
		where: QueryWhere<object>,
		...extra: unknown[]
	): Promise<Model<Record<string, unknown>, 'id'> | null> {
		if (extra.length > 0) {
			return Promise.reject(
				new QueryInputError(
					'firstWhere() takes only a filter. Use the query builder for query options.',
				),
			);
		}

		return modelStatics(this).terminal(
			async (_facade, input, capturedQuery) => {
				const query = capturedQuery.where(input.where);

				return delegateOrmTerminal(query, query.first, ModelQuery.prototype.first);
			},
			{ where },
		);
	}

	firstOrNew<TModel extends object>(
		this: { prototype: TModel },
		match: NoInfer<ModelMatch<ModelAttributes<TModel>>>,
		values?: NoInfer<ModelWriteValues<ModelAttributes<TModel>>>,
	): Promise<TModel>;
	firstOrNew(
		this: object,
		match: ModelMatch<Record<string, unknown>>,
		values: Record<string, unknown> = {},
	): Promise<Model<Record<string, unknown>, 'id'>> {
		return modelStatics(this).terminal(
			async (facade, input, capturedQuery) => {
				assertCreationInput(input, facade.binding.table.columns);
				const existing = await snapshotModelQuery(capturedQuery).whereDynamic(input.match).first();

				if (existing) {
					return existing;
				}

				return facade.newFromRecord({ ...input.match, ...input.values }, false);
			},
			{ match, values },
		);
	}

	firstOrCreate<TModel extends object>(
		this: { prototype: TModel },
		match: NoInfer<ModelMatch<ModelAttributes<TModel>>>,
		values?: NoInfer<ModelWriteValues<ModelAttributes<TModel>>>,
	): Promise<TModel>;
	firstOrCreate(
		this: object,
		match: ModelMatch<Record<string, unknown>>,
		values: Record<string, unknown> = {},
	): Promise<Model<Record<string, unknown>, 'id'>> {
		return modelStatics(this).terminal(
			async (facade, input, capturedQuery) => {
				assertCreationInput(input, facade.binding.table.columns);
				const findExisting = () =>
					snapshotModelQuery(capturedQuery).whereDynamic(input.match).first();

				const existing = await findExisting();

				if (existing) {
					return existing;
				}

				try {
					return await facade.createForRace({ ...input.match, ...input.values });
				} catch (error) {
					if (!isUniqueConstraintError(error)) {
						throw error;
					}

					const raced = await findExisting();

					if (!raced) {
						throw error;
					}

					return raced;
				}
			},
			{ match, values },
		);
	}

	updateOrCreate<TModel extends object>(
		this: { prototype: TModel },
		match: NoInfer<ModelMatch<ModelAttributes<TModel>>>,
		values?: NoInfer<ModelWriteValues<ModelAttributes<TModel>>>,
	): Promise<TModel>;
	updateOrCreate(
		this: object,
		match: ModelMatch<Record<string, unknown>>,
		values: Record<string, unknown> = {},
	): Promise<Model<Record<string, unknown>, 'id'>> {
		return modelStatics(this).terminal(
			async (facade, input, capturedQuery) => {
				assertCreationInput(input, facade.binding.table.columns);
				const findExisting = () =>
					snapshotModelQuery(capturedQuery).whereDynamic(input.match).first();

				const existing = await findExisting();

				if (existing) {
					return existing.update(input.values);
				}

				try {
					return await facade.createForRace({ ...input.match, ...input.values });
				} catch (error) {
					if (!isUniqueConstraintError(error)) {
						throw error;
					}

					const raced = await findExisting();

					if (!raced) {
						throw error;
					}

					return raced.update(input.values);
				}
			},
			{ match, values },
		);
	}
}

function createBoundModel<R extends object, K extends keyof R & string, M extends Model<R, K>>(
	binding: ModelBinding<R, K>,
): BoundModelFacade<R, K, M> {
	return new BoundModelFacade(binding);
}

export {
	BoundModelFacade,
	createBoundModel,
	modelFacade,
	modelStatics,
	morphClassOf,
	resolveRelated,
};
