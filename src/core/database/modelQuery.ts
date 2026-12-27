import type { CursorPaginatedResult, KeysetCursor, KeysetOptions } from '../pagination/index.ts';

import { RecordNotFoundError } from './errors';
import type { FullTextColumn, FullTextOptions } from './fullText.ts';
import type { Model } from './model.ts';
import { applyCasts, hydrateValue } from './modelAttributes.ts';
import { modelStatics } from './modelFacade.ts';
import { runObservers } from './modelObservers.ts';
import { prepareModelUpdate } from './modelPersistence.ts';
import {
	eagerLoadOnModels,
	flattenRelationNames,
	isLoadableModel,
	type LoadableModel,
	loadNested,
	type RelationNameInput,
	resolveModelRelation,
} from './modelRelationLoader';
import type {
	ModelRelationFor,
	ModelRelationInput,
	ModelRelationName,
} from './modelRelationTypes.ts';
import { delegateOrmTerminal, getBindingPorts, ormTerminalRun } from './ormInternal';
import { qualifyColumn, resolveSoftDeleteColumn } from './query.ts';
import { capQueryLimit } from './queryClauses.ts';
import { assertIdentifierValue } from './queryExpression.ts';
import { snapshotQueryPlan } from './queryPlanSnapshot.ts';
import { BelongsToRelationQuery } from './relations/belongsTo.ts';
import type { AnyRelationQuery } from './relations/shared.ts';
import type {
	BelongsToManyRelation,
	BelongsToRelation,
	HasManyRelation,
	HasManyThroughRelation,
	MorphManyRelation,
	MorphOneRelation,
	MorphToRelation,
} from './relationships.ts';
import { type SelectedFields, snapshotTableQuery, TableQuery } from './tableQuery.ts';
import type {
	ModelInput,
	ModelWhere,
	ModelWriteValues,
	NumericAggregateValue,
	QueryLockOptions,
	QueryOptions,
	QueryWhere,
} from './types.ts';

type AnyModel = Model<Record<string, unknown>, 'id'>;

/** What the erased table query's where/orWhere accept. */
type ErasedWhereInput = Parameters<TableQuery<Record<string, unknown>, 'id'>['where']>[0];

type ModelWhereInput<TModel extends object> =
	ModelWhere<ModelAttributes<TModel>> | ((group: ModelFilters<TModel>) => unknown);

/**
 * Hands a typed model filter to the erased table query. Typed filters are narrower at runtime,
 * but TS cannot relate ModelWhere<ModelAttributes<TModel>> to the erased input while TModel is
 * generic; where() and orWhere() share this one widening.
 */
function erasedWhere<TAttributes extends object>(input: ModelWhere<TAttributes>): ErasedWhereInput {
	return input as ErasedWhereInput;
}

/**
 * Hands typed keyset options to the erased table query. KeysetColumn of the erased row
 * type is `never` (no `unknown` column is provably orderable), so no typed options fit it; the
 * table query still validates the columns at runtime. select() and keysetPaginate() share it.
 */
function erasedKeysetOptions<TAttributes>(
	options: KeysetOptions<TAttributes>,
): KeysetOptions<Record<string, unknown>> {
	return options as KeysetOptions<Record<string, unknown>>;
}

type ModelAttributes<TModel> = TModel extends { toObject(): infer TRecord extends object }
	? TRecord
	: Record<string, unknown>;

type ModelIdentifier<TModel> = TModel extends { readonly id: infer TKey } ? TKey : unknown;

type WithAggregates<TModel, Values extends object> = {
	readonly data: Readonly<ModelAttributes<TModel> & Values>;
	toObject(): ModelAttributes<TModel> & Values;
	get<K extends keyof (ModelAttributes<TModel> & Values)>(
		key: K,
	): (ModelAttributes<TModel> & Values)[K];
} & TModel;

type ModelQueryResult<TModel, TCounts extends string = never, Values extends object = object> = [
	TCounts | keyof Values,
] extends [never]
	? TModel
	: WithAggregates<TModel, Values & Record<TCounts, number>>;

type RelatedColumn<M, N extends string> =
	ModelRelationFor<M, N> extends { where(where: infer W): unknown } ? keyof W & string : string;

/**
 * Filters on the primary key, whose column name is only known at runtime. The identifier is
 * whatever the caller passed to find(); the table query validates filter values when it
 * compiles them. Model and query find() share this one claim.
 */
function primaryKeyWhere(primaryKey: string, id: unknown): QueryWhere<object> {
	assertIdentifierValue(id);

	return { [primaryKey]: id };
}

function castPluckedValue(modelClass: object, column: string, value: unknown): unknown {
	const cast = modelStatics(modelClass).$casts?.[column];

	return cast ? hydrateValue(value, cast) : value;
}

/** Read-only plain records; partial selection never acquires model mutation methods. */
class ModelProjection<
	TEntity extends object,
	K extends keyof TEntity & string,
	Row extends object = Pick<TEntity, K>,
> {
	constructor(
		private readonly load: (limit?: number) => Promise<Array<Row>>,
		private readonly page: (
			options: KeysetOptions<TEntity>,
		) => Promise<CursorPaginatedResult<Row, KeysetCursor>>,
		private readonly firstValue: () => Promise<Row | null>,
	) {}
	keysetPaginate(options: KeysetOptions<TEntity>) {
		return this.page(options);
	}
	get(): Promise<Array<Row>> {
		return this.load();
	}
	first(): Promise<Row | null> {
		return this.firstValue();
	}
}

type RawModelQuery = TableQuery<Record<string, unknown>, 'id'>;

let tablePlan: <M extends object, C extends string, V extends object>(
	query: ModelQuery<M, C, V>,
) => RawModelQuery;

function assertSynchronous(result: unknown): void {
	// Relation builders are themselves thenable. Do not trigger an implicit load.
	if (result instanceof Promise) {
		void result.catch(() => {});
		throw new TypeError('Model query constraints must be synchronous.');
	}
}

let snapshotModelQuery: <M extends object, C extends string, V extends object>(
	query: ModelQuery<M, C, V>,
) => ModelQuery<M, C, V>;

/** The part of a model query that only filters rows: what a group of conditions offers. */
class ModelFilters<TModel extends object = AnyModel> {
	readonly #query: RawModelQuery;

	constructor(
		protected readonly modelClass: object,
		query: RawModelQuery,
	) {
		this.#query = query;
	}

	/** Apply a synchronous query constraint when its input is truthy. */
	when<V>(
		value: V,
		apply: (query: this, value: NonNullable<V>) => this | undefined,
		otherwise?: (query: this) => this | undefined,
	): this {
		if (value) {
			assertSynchronous(apply(this, value));
		} else {
			assertSynchronous(otherwise?.(this));
		}

		return this;
	}

	/** Conditions from a callback are one parenthesised group. */
	private group(join: 'where' | 'orWhere', input: ModelWhereInput<TModel>): this {
		if (typeof input !== 'function') {
			this.#query[join](erasedWhere(input));

			return this;
		}

		const rows = new TableQuery(modelStatics(this.modelClass).binding);

		assertSynchronous(input(new ModelFilters<TModel>(this.modelClass, rows)));

		const { whereNodes = [] } = rows.getOptions();

		this.#query[join]((builder) => {
			builder.nodes.push(...whereNodes);
		});

		return this;
	}

	where(input: ModelWhereInput<TModel>): this {
		return this.group('where', input);
	}

	orWhere(input: ModelWhereInput<TModel>): this {
		return this.group('orWhere', input);
	}

	whereFullText(
		columns:
			FullTextColumn<ModelAttributes<TModel>> | readonly FullTextColumn<ModelAttributes<TModel>>[],
		query: string,
		options: FullTextOptions = {},
	): this {
		this.#query.whereFullText(columns, query, options);

		return this;
	}

	orWhereFullText(
		columns:
			FullTextColumn<ModelAttributes<TModel>> | readonly FullTextColumn<ModelAttributes<TModel>>[],
		query: string,
		options: FullTextOptions = {},
	): this {
		this.#query.orWhereFullText(columns, query, options);

		return this;
	}

	/** Qualified/dynamic filters retain existing SQL semantics through an explicit escape hatch. */
	whereDynamic(input: QueryWhere<object>): this {
		this.#query.where(input);

		return this;
	}

	whereNull(column: keyof ModelAttributes<TModel> & string): this {
		this.#query.whereNull(column);

		return this;
	}

	whereNotNull(column: keyof ModelAttributes<TModel> & string): this {
		this.#query.whereNotNull(column);

		return this;
	}

	whereIn<K extends keyof ModelAttributes<TModel> & string>(
		column: K,
		values: readonly ModelInput<ModelAttributes<TModel>[K]>[],
	): this {
		this.#query.whereIn(column, values);

		return this;
	}

	whereNotIn<K extends keyof ModelAttributes<TModel> & string>(
		column: K,
		values: readonly ModelInput<ModelAttributes<TModel>[K]>[],
	): this {
		this.#query.whereNotIn(column, values);

		return this;
	}

	whereExists(sql: string, params: readonly unknown[] = []): this {
		this.#query.whereExists(sql, params);

		return this;
	}

	whereNotExists(sql: string, params: readonly unknown[] = []): this {
		this.#query.whereNotExists(sql, params);

		return this;
	}

	whereHas<Name extends ModelRelationName<TModel>>(
		name: Name,
		constrain?: (query: ModelRelationFor<TModel, Name>) => void,
	): this;
	whereHas(name: string, constrain?: (query: never) => void): this {
		this.constrainExists(name, constrain, false);

		return this;
	}

	whereRelation<Name extends ModelRelationName<TModel>>(
		name: Name,
		condition: ModelRelationFor<TModel, Name> extends { where(where: infer W): unknown }
			? W
			: never,
	): this;
	whereRelation(name: string, condition: unknown): this {
		this.constrainExists(
			name,
			(query: AnyRelationQuery) => {
				Reflect.apply(query.where, query, [condition]);
			},
			false,
		);

		return this;
	}

	whereBelongsTo<R extends object, K extends keyof R & string>(
		owner: Model<R, K>,
		name: ModelRelationName<TModel>,
	): this {
		this.constrainExists(
			name,
			(query: AnyRelationQuery) => {
				if (!(query instanceof BelongsToRelationQuery)) {
					throw new TypeError('Expected a belongsTo relation.');
				}

				query.forOwner(owner);
			},
			false,
		);

		return this;
	}

	has(name: ModelRelationName<TModel>): this {
		this.constrainExists(name, undefined, false);

		return this;
	}

	doesntHave(name: ModelRelationName<TModel>): this {
		this.constrainExists(name, undefined, true);

		return this;
	}

	whereDoesntHave<Name extends ModelRelationName<TModel>>(
		name: Name,
		constrain?: (query: ModelRelationFor<TModel, Name>) => void,
	): this;
	whereDoesntHave(name: string, constrain?: (query: never) => void): this {
		this.constrainExists(name, constrain, true);

		return this;
	}

	/** Calls the relation method `name` on a throwaway model to obtain its relation query. */
	protected relationQuery(dummy: AnyModel, name: string): AnyRelationQuery {
		return resolveModelRelation(dummy, name, modelStatics(this.modelClass).name);
	}

	/** Filter by whether a related record matches; returns the relation query it asked. */
	protected constrainExists(
		name: string,
		constrain: ((query: never) => void) | undefined,
		not: boolean,
	): AnyRelationQuery {
		const statics = modelStatics(this.modelClass);

		const relationQuery = this.relationQuery(statics.newFromRecord({}), name);

		if (constrain) {
			assertSynchronous(Reflect.apply(constrain, undefined, [relationQuery]));
		}

		const exists = relationQuery.toExistsClause(statics.binding.table.name);

		if (not) {
			this.whereNotExists(exists.sql, exists.params);
		} else {
			this.whereExists(exists.sql, exists.params);
		}

		return relationQuery;
	}
}

class ModelQuery<
	TModel extends object = AnyModel,
	TCounts extends string = never,
	Values extends object = object,
> extends ModelFilters<TModel> {
	private readonly eager: Array<{
		name: string;
		paths: string[];
		relationQuery: AnyRelationQuery;
		constrained?: boolean;
	}> = [];

	readonly #query: RawModelQuery;
	constructor(modelClass: object, query: RawModelQuery) {
		super(modelClass, query);
		this.#query = query;
	}

	static {
		tablePlan = (query) => query.#query;
		snapshotModelQuery = (query) => query.snapshot();
	}
	private snapshot(): ModelQuery<TModel, TCounts, Values> {
		getBindingPorts(modelStatics(this.modelClass).binding).assertActive();
		const plan = new ModelQuery<TModel, TCounts, Values>(
			this.modelClass,
			snapshotTableQuery(this.#query),
		);

		plan.eager.push(
			...this.eager.map((item) => ({
				...item,
				paths: [...item.paths],
				relationQuery: item.relationQuery.snapshot(),
			})),
		);

		return plan;
	}

	private terminal<V>(work: (plan: ModelQuery<TModel, TCounts, Values>) => Promise<V>): Promise<V>;
	private terminal<V, A>(
		work: (plan: ModelQuery<TModel, TCounts, Values>, input: A) => Promise<V>,
		input: A,
	): Promise<V>;
	private terminal<V, A>(
		work: (plan: ModelQuery<TModel, TCounts, Values>, input: A | undefined) => Promise<V>,
		input?: A,
	): Promise<V> {
		const facade = modelStatics(this.modelClass);

		const run = ormTerminalRun(
			this,
			facade.binding.run,
			getBindingPorts(facade.binding).assertActive,
		);

		let plan: ModelQuery<TModel, TCounts, Values>;

		let captured: A | undefined;

		try {
			getBindingPorts(facade.binding).assertActive();
			captured = snapshotQueryPlan(input);
			plan = this.snapshot();
		} catch (error) {
			return run(() => {
				throw error;
			});
		}

		return run(() => work(plan, captured));
	}

	with(...relations: ModelRelationInput<TModel>[]): this {
		const dummy = modelStatics(this.modelClass).newFromRecord({}, false);

		for (const path of flattenRelationNames(relations)) {
			const name = path.split('.')[0] ?? path;

			const existing = this.eager.find((item) => item.name === name);

			if (existing) {
				existing.paths.push(path);
				continue;
			}

			const relationQuery = this.relationQuery(dummy, name).snapshot();

			relationQuery.applyEagerLoad(this.#query, name);
			this.eager.push({ name, paths: [path], relationQuery });
		}

		return this;
	}

	select<const C extends readonly (keyof ModelAttributes<TModel> & string)[]>(
		...columns: C
	): ModelProjection<
		ModelAttributes<TModel>,
		C[number],
		SelectedFields<ModelAttributes<TModel>, C>
	>;
	select<K extends keyof ModelAttributes<TModel> & string>(
		...columns: readonly K[]
	): ModelProjection<ModelAttributes<TModel>, K> {
		const source = this.snapshot();

		// Raw selected columns become the model's declared (hydrated) attribute types here.
		const hydrate = (
			plan: ModelQuery<TModel, TCounts, Values>,
			row: Record<string, unknown>,
		): Pick<ModelAttributes<TModel>, K> =>
			applyCasts(row, modelStatics(plan.modelClass).$casts, 'hydrate') as Pick<
				ModelAttributes<TModel>,
				K
			>;

		return new ModelProjection(
			(limit) =>
				source.terminal(
					async (plan, captured) => {
						const rows = await delegateOrmTerminal(
							plan.#query,
							plan.#query.project,
							TableQuery.prototype.project,
							captured.columns,
							captured.limit,
						);

						return rows.map((row) => hydrate(plan, row));
					},
					{ columns, limit },
				),
			(options) =>
				source.terminal(
					async (plan, captured) => {
						const page = await delegateOrmTerminal(
							plan.#query,
							plan.#query.projectKeyset,
							TableQuery.prototype.projectKeyset,
							captured.columns,
							erasedKeysetOptions(captured.options),
						);

						return {
							...page,
							data: page.data.map((row) => hydrate(plan, row)),
						};
					},
					{ columns, options },
				),
			() =>
				source.terminal(
					async (plan, captured) => {
						const row = (
							await delegateOrmTerminal(
								plan.#query,
								plan.#query.project,
								TableQuery.prototype.project,
								captured.columns,
								1,
							)
						)[0];

						return row ? hydrate(plan, row) : null;
					},
					{ columns },
				),
		);
	}

	lockForUpdate(options: QueryLockOptions = {}): this {
		this.#query.lockForUpdate(options);

		return this;
	}

	sharedLock(options: QueryLockOptions = {}): this {
		this.#query.sharedLock(options);

		return this;
	}

	orderBy(orderBy: QueryOptions<ModelAttributes<TModel>>['orderBy']): this {
		this.#query.orderBy(orderBy as QueryOptions<Record<string, unknown>>['orderBy']);

		return this;
	}

	orderByDesc(column: keyof ModelAttributes<TModel> & string): this {
		return this.orderBy({ column, direction: 'desc' });
	}

	limit(limit: number): this {
		this.#query.limit(limit);

		return this;
	}

	offset(offset: number): this {
		this.#query.offset(offset);

		return this;
	}

	groupBy(groupBy: QueryOptions<object>['groupBy']): this {
		this.#query.groupBy(groupBy);

		return this;
	}

	having(having: QueryWhere<object>): this {
		this.#query.having(having);

		return this;
	}

	join(left: `${string}.${string}`, right: `${string}.${string}`): this {
		this.#query.join(left, right);

		return this;
	}

	leftJoin(left: `${string}.${string}`, right: `${string}.${string}`): this {
		this.#query.leftJoin(left, right);

		return this;
	}

	paginate(options: { page: number; perPage: number }): Promise<{
		data: ModelQueryResult<TModel, TCounts, Values>[];
		meta: Awaited<ReturnType<TableQuery<Record<string, unknown>, 'id'>['paginate']>>['meta'];
	}> {
		return this.terminal(async (plan, captured) => {
			const eager = [...plan.eager];

			const { data, meta } = await delegateOrmTerminal(
				plan.#query,
				plan.#query.paginate,
				TableQuery.prototype.paginate,
				captured,
			);

			return { data: await plan.hydrateRows(data, eager), meta };
		}, options);
	}

	withWhereHas<Name extends ModelRelationName<TModel>>(
		name: Name,
		constrain?: (
			query: ModelRelationFor<TModel, Name>,
		) => ModelRelationFor<TModel, Name> | undefined,
	): this;
	withWhereHas(name: string, constrain?: (query: never) => void): this {
		const existing = this.eager.find((item) => item.name === name);

		if (existing?.constrained) {
			throw new TypeError(`Eager relation ${name} is already constrained by withWhereHas.`);
		}

		const prepared = this.constrainExists(name, constrain, false).snapshot();

		prepared.applyEagerLoad(this.#query, name);

		if (existing) {
			existing.relationQuery = prepared;
			existing.constrained = true;
		} else {
			this.eager.push({ name, paths: [], relationQuery: prepared, constrained: true });
		}

		return this;
	}

	// Parameters<generic method> erases related records and turns their keys into never.
	// Named argument tuples retain inference and preserve exact runtime forwarding.
	withHasMany<
		TChild extends object,
		LocalKey extends keyof Record<string, unknown> & string,
		ForeignKey extends keyof TChild & string,
		Alias extends string,
		ChildKey extends keyof TChild & string = keyof TChild & string,
	>(
		...args: [
			as: Alias,
			relation: HasManyRelation<Record<string, unknown>, TChild, LocalKey, ForeignKey>,
			childTable: TableQuery<TChild, ChildKey>,
			options?: Omit<QueryOptions<TChild>, 'where'>,
		]
	): this {
		this.#query.withHasMany(...args);

		return this;
	}

	withBelongsTo<
		TParent extends object,
		ForeignKey extends keyof Record<string, unknown> & string,
		OwnerKey extends keyof TParent & string,
		Alias extends string,
	>(
		...args: [
			as: Alias,
			relation: BelongsToRelation<Record<string, unknown>, TParent, ForeignKey, OwnerKey>,
			parentTable: TableQuery<TParent, OwnerKey>,
			options?: Omit<QueryOptions<TParent>, 'where'>,
		]
	): this {
		this.#query.withBelongsTo(...args);

		return this;
	}

	withBelongsToMany<
		TRelated extends object,
		Pivot extends object,
		ParentKey extends keyof Record<string, unknown> & string,
		RelatedKey extends keyof TRelated & string,
		ForeignPivotKey extends keyof Pivot & string,
		RelatedPivotKey extends keyof Pivot & string,
		Alias extends string,
	>(
		...args: [
			as: Alias,
			relation: BelongsToManyRelation<
				Record<string, unknown>,
				TRelated,
				Pivot,
				ParentKey,
				RelatedKey,
				ForeignPivotKey,
				RelatedPivotKey
			>,
			relatedTable: TableQuery<TRelated, RelatedKey>,
			options?: Omit<QueryOptions<TRelated>, 'where'>,
		]
	): this {
		this.#query.withBelongsToMany(...args);

		return this;
	}

	withMorphMany<
		TChild extends object,
		LocalKey extends keyof Record<string, unknown> & string,
		MorphTypeKey extends keyof TChild & string,
		MorphIdKey extends keyof TChild & string,
		Alias extends string,
		ChildKey extends keyof TChild & string = keyof TChild & string,
	>(
		...args: [
			as: Alias,
			relation: MorphManyRelation<
				Record<string, unknown>,
				TChild,
				LocalKey,
				MorphTypeKey,
				MorphIdKey
			>,
			childTable: TableQuery<TChild, ChildKey>,
			options?: Omit<QueryOptions<TChild>, 'where'>,
		]
	): this {
		this.#query.withMorphMany(...args);

		return this;
	}

	withMorphOne<
		TChild extends object,
		LocalKey extends keyof Record<string, unknown> & string,
		MorphTypeKey extends keyof TChild & string,
		MorphIdKey extends keyof TChild & string,
		Alias extends string,
		ChildKey extends keyof TChild & string = keyof TChild & string,
	>(
		...args: [
			as: Alias,
			relation: MorphOneRelation<
				Record<string, unknown>,
				TChild,
				LocalKey,
				MorphTypeKey,
				MorphIdKey
			>,
			childTable: TableQuery<TChild, ChildKey>,
			options?: Omit<QueryOptions<TChild>, 'where'>,
		]
	): this {
		this.#query.withMorphOne(...args);

		return this;
	}

	withMorphTo<
		TParent extends object,
		MorphTypeKey extends keyof Record<string, unknown> & string,
		MorphIdKey extends keyof Record<string, unknown> & string,
		Alias extends string,
		ParentKey extends keyof TParent & string = keyof TParent & string,
	>(
		...args: [
			as: Alias,
			relation: MorphToRelation<Record<string, unknown>, MorphTypeKey, MorphIdKey>,
			tablesByType: ReadonlyMap<string, TableQuery<TParent, ParentKey>>,
			options?: Omit<QueryOptions<TParent>, 'where'>,
			optionsByType?: ReadonlyMap<string, QueryOptions<TParent>>,
		]
	): this {
		this.#query.withMorphTo(...args);

		return this;
	}

	withHasManyThrough<
		TFar extends object,
		LocalKey extends keyof Record<string, unknown> & string,
		SecondKey extends keyof TFar & string,
		Alias extends string,
		FarKey extends keyof TFar & string = keyof TFar & string,
	>(
		...args: [
			as: Alias,
			relation: HasManyThroughRelation<
				Record<string, unknown>,
				TFar,
				LocalKey,
				string,
				string,
				SecondKey
			>,
			farTable: TableQuery<TFar, FarKey>,
			options?: Omit<QueryOptions<TFar>, 'where'>,
		]
	): this {
		this.#query.withHasManyThrough(...args);

		return this;
	}

	withTrashed(): this {
		this.#query.withTrashed();

		return this;
	}

	onlyTrashed(): this {
		this.#query.onlyTrashed();

		return this;
	}

	/** Set-based writes apply assignment, casts and scopes without per-model observers or effects. */
	update(changes: ModelWriteValues<ModelAttributes<TModel>>): Promise<number> {
		return this.terminal(async (plan, values) => {
			plan.assertNoWriteEagerLoads();

			const payload = await prepareModelUpdate(modelStatics(plan.modelClass), values);

			const affected = await plan.#query.update(payload);

			await getBindingPorts(modelStatics(plan.modelClass).binding).publishBulk('updated', affected);

			return affected;
		}, changes);
	}

	/** Set-based delete applies the query scopes and the table's soft-delete policy. */
	delete(): Promise<number> {
		return this.terminal(async (plan) => {
			plan.assertNoWriteEagerLoads();

			const { binding } = modelStatics(plan.modelClass);

			const ports = getBindingPorts(binding);

			const action = resolveSoftDeleteColumn(binding.table) ? 'deleted' : 'force-deleted';

			ports.assertMutation(action, 'bulk');
			const affected = await plan.#query.delete();

			await ports.publishBulk(action, affected);

			return affected;
		});
	}

	private assertNoWriteEagerLoads(): void {
		if (this.eager.length) {
			throw new Error('Conditional writes do not support eager loading.');
		}
	}

	get(): Promise<ModelQueryResult<TModel, TCounts, Values>[]> {
		return this.terminal(async (plan) => {
			const eager = [...plan.eager];

			return await plan.hydrateRows(
				await delegateOrmTerminal(plan.#query, plan.#query.get, TableQuery.prototype.get),
				eager,
			);
		});
	}

	chunk(
		count: number,
		callback: (
			rows: ModelQueryResult<TModel, TCounts, Values>[],
			// biome-ignore lint/suspicious/noConfusingVoidType: callbacks may return nothing to continue.
		) => boolean | void | Promise<boolean | void>,
	): Promise<void> {
		return this.terminal(async (plan) =>
			delegateOrmTerminal(
				plan.#query,
				plan.#query.chunk,
				TableQuery.prototype.chunk,
				count,
				async (rows) => callback(await plan.hydrateRows(rows)),
			),
		);
	}

	chunkById(
		count: number,
		callback: (
			rows: ModelQueryResult<TModel, TCounts, Values>[],
			// biome-ignore lint/suspicious/noConfusingVoidType: callbacks may return nothing to continue.
		) => boolean | void | Promise<boolean | void>,
	): Promise<void> {
		return this.terminal(async (plan) =>
			delegateOrmTerminal(
				plan.#query,
				plan.#query.chunkById,
				TableQuery.prototype.chunkById,
				count,
				async (rows) => callback(await plan.hydrateRows(rows)),
			),
		);
	}

	lazy(count = 1000): AsyncGenerator<ModelQueryResult<TModel, TCounts, Values>> {
		const plan = this.snapshot();

		const rows = plan.#query.lazy(count);

		const binding = modelStatics(plan.modelClass).binding;

		return (async function* () {
			let batch: Record<string, unknown>[] = [];

			for await (const row of rows) {
				batch.push(row);

				if (batch.length === count) {
					yield* await binding.run(() => plan.hydrateRows(batch));
					batch = [];
				}
			}

			if (batch.length) {
				yield* await binding.run(() => plan.hydrateRows(batch));
			}
		})();
	}

	keysetPaginate(options: KeysetOptions<ModelAttributes<TModel>>) {
		return this.terminal(async (plan, captured) => {
			const eager = [...plan.eager];

			const page = await delegateOrmTerminal(
				plan.#query,
				plan.#query.keysetPaginate,
				TableQuery.prototype.keysetPaginate,
				erasedKeysetOptions(captured),
			);

			return { ...page, data: await plan.hydrateRows(page.data, eager) };
		}, options);
	}

	private async hydrateRows(
		rows: readonly Record<string, unknown>[],
		eager = [...this.eager],
	): Promise<ModelQueryResult<TModel, TCounts, Values>[]> {
		const statics = modelStatics(this.modelClass);

		const ports = getBindingPorts(statics.binding);

		const hasObservers = ports.observers.length > 0;

		const models: AnyModel[] = [];

		const knownAbsentMorphRoots = new Map<object, Set<string>>();

		const nested: string[] = [];

		const nestedRoots = new Set<string>();

		for (const { name, paths } of eager) {
			for (const path of paths) {
				if (path.includes('.')) {
					nested.push(path);
					nestedRoots.add(name);
				}
			}
		}

		for (const row of rows) {
			const model = statics.newFromRecord(row, true);

			let absentMorphRoots: Set<string> | undefined;

			for (const { name, relationQuery } of eager) {
				const traverse = nestedRoots.has(name);

				const value = relationQuery.hydrateEager(row, name, traverse);

				model.setLoaded(name, value);

				// Observers may invalidate a loaded relation before nested traversal.
				if (traverse && !hasObservers && relationQuery.kind === 'morphTo' && value === undefined) {
					absentMorphRoots ??= new Set();
					absentMorphRoots.add(name);
				} else {
					absentMorphRoots?.delete(name);
				}
			}

			if (absentMorphRoots?.size) {
				knownAbsentMorphRoots.set(model, absentMorphRoots);
			}

			models.push(model);
		}

		// The prepared constructor verifies that every model uses this binding. An
		// empty observer list only needs the post-construction authority check once.
		if (hasObservers) {
			await Promise.all(models.map((model) => runObservers(model, 'retrieved')));
		} else if (models.length > 0) {
			ports.assertActive();
		}

		if (nested.length > 0) {
			await eagerLoadOnModels(models.filter(isLoadableModel), nested, knownAbsentMorphRoots);
		}

		// Existential recovery: modelClass is erased to `object`, and TModel/TCounts are fixed by
		// whoever created this query for that class and added each withCount alias to its select.
		return models as unknown as ModelQueryResult<TModel, TCounts, Values>[];
	}

	first(): Promise<ModelQueryResult<TModel, TCounts, Values> | null> {
		return this.terminal(async (plan) => {
			const row = await delegateOrmTerminal(
				plan.#query,
				plan.#query.first,
				TableQuery.prototype.first,
			);

			if (row === null) {
				return null;
			}

			const [model] = await plan.hydrateRows([row]);

			return model ?? null;
		});
	}

	async firstOr<F>(
		fallback: () => F | Promise<F>,
	): Promise<ModelQueryResult<TModel, TCounts, Values> | F> {
		return (await this.first()) ?? fallback();
	}

	/** At most two rows are needed to distinguish zero, one and several matches. */
	sole(): Promise<ModelQueryResult<TModel, TCounts, Values>> {
		return this.terminal(async (plan) => {
			plan.limit(capQueryLimit(plan.#query.getOptions().limit, 2));
			const rows = await delegateOrmTerminal(
				plan.#query,
				plan.#query.get,
				TableQuery.prototype.get,
			);

			if (rows.length > 1) {
				throw new RangeError('Expected one record, found multiple.');
			}

			const [model] = await plan.hydrateRows(rows);

			if (!model) {
				throw new RecordNotFoundError('Sole record not found.');
			}

			return model;
		});
	}

	/** PostgreSQL's plan for this query; see {@link TableQuery.explain}. */
	explain(options: { readonly analyze?: boolean } = {}): Promise<string> {
		return this.terminal(
			(plan, analyze) => plan.#query.explain({ analyze }),
			options.analyze === true,
		);
	}

	count(): Promise<number> {
		return this.terminal(async (plan) => {
			return delegateOrmTerminal(plan.#query, plan.#query.count, TableQuery.prototype.count);
		});
	}

	exists(): Promise<boolean> {
		return this.terminal((plan) => plan.#query.exists());
	}

	async pluck(column: string): Promise<unknown[]>;
	async pluck(column: string, keyBy: string): Promise<Map<unknown, unknown>>;
	pluck(column: string, keyBy?: string): Promise<unknown[] | Map<unknown, unknown>> {
		return this.terminal(async (plan) => {
			if (keyBy === undefined) {
				const values = await plan.#query.pluck(column);

				return values.map((value) => castPluckedValue(plan.modelClass, column, value));
			}

			const keyed = await plan.#query.pluck(column, keyBy);

			const result = new Map<unknown, unknown>();

			for (const [key, value] of keyed) {
				result.set(
					castPluckedValue(plan.modelClass, keyBy, key),
					castPluckedValue(plan.modelClass, column, value),
				);
			}

			return result;
		});
	}

	value(column: string): Promise<unknown> {
		return this.terminal(async (plan) => {
			const value = await delegateOrmTerminal(
				plan.#query,
				plan.#query.value,
				TableQuery.prototype.value,
				column,
			);

			return castPluckedValue(plan.modelClass, column, value);
		});
	}

	find(id: ModelIdentifier<TModel>): Promise<ModelQueryResult<TModel, TCounts, Values> | null> {
		return this.terminal(async (plan, captured) => {
			const primaryKey = modelStatics(plan.modelClass).binding.table.primaryKey;

			// A key narrows the entire predicate, including all earlier OR branches.
			plan.#query.protectWhere();
			plan.whereDynamic(primaryKeyWhere(primaryKey, captured));

			return delegateOrmTerminal(plan, plan.first, ModelQuery.prototype.first);
		}, id);
	}

	findOrFail(
		id: ModelIdentifier<TModel>,
		errorFactory?: (id: unknown) => Error,
	): Promise<ModelQueryResult<TModel, TCounts, Values>> {
		return this.terminal(
			async (plan, captured) => {
				const model = await delegateOrmTerminal(
					plan,
					plan.find,
					ModelQuery.prototype.find,
					captured.id,
				);

				if (model) {
					return model;
				}

				throw (
					captured.errorFactory?.(captured.id) ??
					new RecordNotFoundError(
						`${modelStatics(plan.modelClass).name} ${String(captured.id)} not found.`,
					)
				);
			},
			{ id, errorFactory },
		);
	}

	// biome-ignore lint/suspicious/noThenProperty: ModelQuery is thenable so `await User.where(...)` loads models.
	then(
		onfulfilled?: ((value: ModelQueryResult<TModel, TCounts, Values>[]) => unknown) | null,
		onrejected?: ((reason: unknown) => unknown) | null,
	): Promise<unknown> {
		return this.get().then(onfulfilled ?? undefined, onrejected ?? undefined);
	}

	withSum<
		Name extends ModelRelationName<TModel>,
		Column extends RelatedColumn<TModel, Name>,
		Alias extends string = `${Name}_sum_${Column}`,
	>(
		name: Name,
		column: Column,
		alias?: Alias,
	): ModelQuery<TModel, TCounts, Values & Record<Alias, NumericAggregateValue | null>>;
	withSum(name: string, column: string, alias = `${name}_sum_${column}`): object {
		return this.aggregate(name, alias, 'SUM', column);
	}
	withAvg<
		Name extends ModelRelationName<TModel>,
		Column extends RelatedColumn<TModel, Name>,
		Alias extends string = `${Name}_avg_${Column}`,
	>(
		name: Name,
		column: Column,
		alias?: Alias,
	): ModelQuery<TModel, TCounts, Values & Record<Alias, NumericAggregateValue | null>>;
	withAvg(name: string, column: string, alias = `${name}_avg_${column}`): object {
		return this.aggregate(name, alias, 'AVG', column);
	}
	withExists<Name extends ModelRelationName<TModel>, Alias extends string = `${Name}_exists`>(
		name: Name,
		alias?: Alias,
	): ModelQuery<TModel, TCounts, Values & Record<Alias, boolean>>;
	withExists(name: string, alias = `${name}_exists`): object {
		return this.aggregate(name, alias, 'EXISTS');
	}
	withCount<TName extends ModelRelationName<TModel>, TAlias extends string = `${TName}_count`>(
		name: TName,
		alias?: TAlias,
	): ModelQuery<TModel, TCounts | TAlias, Values>;
	withCount(name: string, alias = `${name}_count`): this {
		const statics = modelStatics(this.modelClass);

		const cast = statics.$casts?.[alias];

		if (cast === 'bool' || cast === 'boolean' || cast === 'date' || cast === 'datetime') {
			throw new TypeError('withCount aliases must retain their numeric representation.');
		}

		return this.aggregate(name, alias, 'COUNT');
	}
	private aggregate(
		name: string,
		alias: string,
		operation: 'COUNT' | 'AVG' | 'SUM' | 'EXISTS',
		column?: string,
	): this {
		const statics = modelStatics(this.modelClass);

		if (operation !== 'COUNT' && statics.$casts?.[alias]) {
			throw new TypeError('Aggregate aliases cannot use model casts.');
		}

		const relationQuery = this.relationQuery(statics.newFromRecord({}), name);

		const exists = relationQuery.toExistsClause(statics.binding.table.name);

		if (!exists.sql.startsWith('SELECT 1 ')) {
			throw new Error(`Cannot count relation ${name}: unexpected subquery shape.`);
		}

		if (operation === 'EXISTS') {
			this.#query.withSubqueryAggregate(
				alias,
				`SELECT EXISTS (${exists.sql})`,
				exists.params,
				'boolean',
			);

			return this;
		}

		const tail = exists.sql.slice('SELECT 1 '.length);

		if (operation === 'COUNT') {
			this.#query.withSubqueryCount(alias, `SELECT COUNT(*) ${tail}`, exists.params);

			return this;
		}

		if (!column || !exists.target?.columns.includes(column)) {
			throw new TypeError(
				'A relation aggregate requires a declared target column on a single table.',
			);
		}

		getBindingPorts(statics.binding).ciphers.get(exists.target.name)?.refuse(column, 'aggregate');

		const qualified = qualifyColumn(statics.binding.dialect, exists.target.name, column);

		this.#query.withSubqueryAggregate(
			alias,
			`SELECT ${operation}(${qualified}) ${tail}`,
			exists.params,
			'numeric',
		);

		return this;
	}
}

export type {
	AnyModel,
	LoadableModel,
	ModelAttributes,
	ModelIdentifier,
	ModelQueryResult,
	ModelRelationFor,
	ModelRelationInput,
	ModelRelationName,
	RelationNameInput,
};
export {
	flattenRelationNames,
	loadNested,
	ModelFilters,
	ModelProjection,
	ModelQuery,
	primaryKeyWhere,
	resolveModelRelation,
	tablePlan,
	snapshotModelQuery,
};
