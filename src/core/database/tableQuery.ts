import { getBindingPorts, ormTerminalRun } from '#strata-orm-internal';

import type { KeysetOptions, PaginatedResult } from '../pagination/index.ts';

import type { TableBinding } from './definitions.ts';
import type { FullTextColumn, FullTextOptions } from './fullText.ts';
import { projectPluck, uniqueColumnSelect } from './pluck.ts';
import { parseQualifiedColumn } from './query.ts';
import { membership, op } from './queryExpression.ts';
import { snapshotQueryPlan } from './queryPlanSnapshot';
import { assertWhereObject } from './queryWhere.ts';
import { assertRestrictedWrite } from './queryWrite.ts';
import type {
	BelongsToManyRelation,
	BelongsToRelation,
	HasManyRelation,
	HasManyThroughRelation,
	MorphManyRelation,
	MorphOneRelation,
	MorphToRelation,
} from './relationships.ts';
import { getByRelationKey } from './relationships.ts';
import type { TableDefinition } from './table.ts';
import { aggregateColumn, countRowsGroupedBy, sumRowsBy } from './tableAggregates.ts';
import { assertRelatedTable, type ErrorFactory, keyWhere } from './tablePorts.ts';
import {
	chunkRows,
	chunkRowsById,
	countRows,
	cursorPaginateRows,
	findAllRows,
	findRowById,
	findRowByIdOrThrow,
	findRowsByIds,
	findRowsWhere,
	iterateRowChunks,
	keysetPaginateRows,
	paginateRows,
} from './tableReads.ts';
import {
	findHasManyThrough,
	loadBelongsTo,
	loadBelongsToMany,
	loadHasMany,
	loadHasManyThrough,
	loadMorphMany,
	loadMorphOne,
	loadMorphTo,
} from './tableRelationLoaders.ts';
import {
	createRow,
	deleteRowById,
	executeConditionalWrite,
	forceDeleteRowById,
	incrementRowById,
	insertRows,
	restoreRowById,
	softDeleteReturning,
	updateRowById,
	updateRowByIdOrThrow,
	updateRowsWhereReturning,
	upsertRow,
} from './tableWrites.ts';
import type {
	ModelWhere,
	MutationValues,
	NumericAggregateValue,
	QueryFilterValue,
	QueryJoin,
	QueryLockOptions,
	QueryOptions,
	QueryWhere,
	ScalarAggregateValue,
	UpdateValues,
} from './types.ts';
import { WhereBuilder, type WhereNode } from './whereBuilder.ts';

type LoadedRow = Record<string, unknown>;

type TableWhere<R> = ModelWhere<R> & Partial<Record<`${string}.${string}`, QueryFilterValue>>;

/**
 * One registered eager load. Each registration closes over its own typed relation,
 * options and related table binding, so the heterogeneous related row types
 * are never erased into shared storage.
 */
type EagerLoad<TEntity extends object, PrimaryKey extends keyof TEntity & string> = {
	/** A detached copy: relation metadata and options are snapshotted; bindings keep identity. */
	snapshot(): EagerLoad<TEntity, PrimaryKey>;
	hydrate(
		plan: TableQuery<TEntity, PrimaryKey>,
		rows: readonly TEntity[],
		result: Array<TEntity & LoadedRow>,
	): Promise<void>;
};

/** Relation metadata and options captured at registration; snapshotted per terminal call. */
type EagerState<TRelation, TOptions> = { relation: TRelation; options: TOptions };

/** Writes an eager-loaded value onto a result row under its alias. */
function setLoaded(row: LoadedRow, as: string, value: unknown): void {
	row[as] = value;
}

/**
 * An eager load whose loader groups related values by one parent-row column (`key`).
 * Loading and matching both read the relation from the same per-terminal snapshot.
 * `many` loads give unmatched parents a fresh empty array; single loads leave them undefined.
 */
function keyedEagerLoad<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TRelation,
	TOptions,
	V,
>(
	as: string,
	/** Reads the parent-row key from the relation snapshot the load itself uses. */
	key: (relation: TRelation) => keyof TEntity,
	many: boolean,
	state: EagerState<TRelation, TOptions>,
	load: (
		plan: TableQuery<TEntity, PrimaryKey>,
		rows: readonly TEntity[],
		state: EagerState<TRelation, TOptions>,
	) => Promise<ReadonlyMap<unknown, V>>,
): EagerLoad<TEntity, PrimaryKey> {
	return {
		snapshot: () =>
			keyedEagerLoad(
				as,
				key,
				many,
				{ relation: snapshotQueryPlan(state.relation), options: snapshotQueryPlan(state.options) },
				load,
			),
		hydrate: async (plan, rows, result) => {
			const grouped = await load(plan, rows, state);

			const parentKey = key(state.relation);

			for (const row of result) {
				const value = getByRelationKey(grouped, row[parentKey]);

				setLoaded(row, as, many ? (value ?? []) : value);
			}
		},
	};
}

let getTableBinding: <R extends object, K extends keyof R & string>(
	query: TableQuery<R, K>,
) => TableBinding<R, K>;

let snapshotTableQuery: <R extends object, K extends keyof R & string>(
	query: TableQuery<R, K>,
) => TableQuery<R, K>;

class TableQuery<TEntity extends object, PrimaryKey extends keyof TEntity & string> {
	static {
		getTableBinding = (query) => query.#binding;
		snapshotTableQuery = <R extends object, K extends keyof R & string>(
			query: TableQuery<R, K>,
		): TableQuery<R, K> => {
			getBindingPorts(query.#binding).assertActive();

			return query.snapshot();
		};
	}

	private readonly eagerLoads: EagerLoad<TEntity, PrimaryKey>[] = [];
	private readonly whereNodes: WhereNode<TEntity>[] = [];
	private readonly protectedWhere: WhereNode<TEntity>[] = [];

	readonly #binding: TableBinding<TEntity, PrimaryKey>;

	constructor(
		binding: TableBinding<TEntity, PrimaryKey>,
		private whereClause?: QueryWhere<TEntity>,
		private queryOptions: Omit<QueryOptions<TEntity>, 'where' | 'whereNodes'> = {},
	) {
		this.#binding = binding;
		getBindingPorts(binding).assertActive();
	}

	getTable(): TableDefinition<TEntity, PrimaryKey> {
		return this.#binding.table;
	}

	/** Set explicit SQL options while preserving the predicates on this builder. */
	withOptions(options: QueryOptions<TEntity>): this {
		const { where, whereNodes, ...rest } = options;

		if (where && Object.keys(where).length) {
			this.whereNodes.push({ kind: 'and', where });
		}

		if (whereNodes) {
			this.whereNodes.push(...whereNodes);
		}

		this.queryOptions = { ...this.queryOptions, ...rest };

		return this;
	}

	where(input: TableWhere<TEntity> | ((builder: WhereBuilder<TEntity>) => void)): this;
	where(input: QueryWhere<TEntity> | ((builder: WhereBuilder<TEntity>) => void)): this {
		if (typeof input === 'function') {
			const builder = new WhereBuilder<TEntity>();

			input(builder);

			if (builder.nodes.length > 0) {
				this.whereNodes.push({ kind: 'and', group: builder.nodes });
			}

			return this;
		}

		assertWhereObject(input);
		this.whereNodes.push({ kind: 'and', where: { ...input } });

		return this;
	}

	whereFullText(
		columns: FullTextColumn<TEntity> | readonly FullTextColumn<TEntity>[],
		query: string,
		options: FullTextOptions = {},
	): this {
		this.where((builder) => builder.whereFullText(columns, query, options));

		return this;
	}

	orWhereFullText(
		columns: FullTextColumn<TEntity> | readonly FullTextColumn<TEntity>[],
		query: string,
		options: FullTextOptions = {},
	): this {
		this.orWhere((builder) => builder.whereFullText(columns, query, options));

		return this;
	}

	/** Preserve completed scope predicates separately from subsequent caller OR conditions. */
	protectWhere(): this {
		const nodes: WhereNode<TEntity>[] = [];

		if (this.whereClause && Object.keys(this.whereClause).length > 0) {
			nodes.push({ kind: 'and', where: this.whereClause });
		}

		nodes.push(...this.whereNodes);

		if (nodes.length > 0) {
			this.protectedWhere.push({ kind: 'and', group: nodes });
		}

		this.whereClause = undefined;
		this.whereNodes.length = 0;

		return this;
	}

	orWhere(input: TableWhere<TEntity> | ((builder: WhereBuilder<TEntity>) => void)): this;
	orWhere(input: QueryWhere<TEntity> | ((builder: WhereBuilder<TEntity>) => void)): this {
		if (typeof input === 'function') {
			const builder = new WhereBuilder<TEntity>();

			input(builder);

			if (builder.nodes.length > 0) {
				this.whereNodes.push({ kind: 'or', group: builder.nodes });
			}

			return this;
		}

		assertWhereObject(input);
		this.whereNodes.push({ kind: 'or', where: input });

		return this;
	}

	lockForUpdate(options: QueryLockOptions = {}): this {
		this.queryOptions = {
			...this.queryOptions,
			lock: {
				...options,
				of: options.of ? [...options.of] : undefined,
				mode: 'update',
			},
		};

		return this;
	}

	sharedLock(options: QueryLockOptions = {}): this {
		this.queryOptions = {
			...this.queryOptions,
			lock: {
				...options,
				of: options.of ? [...options.of] : undefined,
				mode: 'share',
			},
		};

		return this;
	}

	orderBy(orderBy: QueryOptions<TEntity>['orderBy']): this {
		this.queryOptions = { ...this.queryOptions, orderBy };

		return this;
	}

	limit(limit: number): this {
		this.queryOptions = { ...this.queryOptions, limit };

		return this;
	}

	whereNull(column: keyof TEntity & string): this {
		return this.whereColumn(column, null);
	}

	whereNotNull(column: keyof TEntity & string): this {
		return this.whereColumn(column, op({ isNull: false }));
	}

	whereNotIn(column: keyof TEntity & string, values: readonly unknown[]): this {
		return this.whereColumn(column, membership(values, true));
	}

	private whereColumn(column: keyof TEntity & string, value: QueryFilterValue): this {
		const where: Partial<Record<string, QueryFilterValue>> = { [column]: value };

		this.whereNodes.push({ kind: 'and', where });

		return this;
	}

	withSubqueryCount(alias: string, sql: string, params: readonly unknown[] = []): this {
		const table = this.#binding.table;

		const existing =
			this.queryOptions.select ??
			table.columns.map((column) => ({
				kind: 'column' as const,
				table: table.name,
				column,
			}));

		this.queryOptions = {
			...this.queryOptions,
			select: [...existing, { kind: 'subqueryCount', sql, params, as: alias }],
		};

		return this;
	}

	whereIn(column: keyof TEntity & string, values: readonly unknown[]): this {
		return this.whereColumn(column, membership(values));
	}

	whereExists(sql: string, params: readonly unknown[] = []): this {
		this.whereNodes.push({ kind: 'and', exists: { sql, params } });

		return this;
	}

	whereNotExists(sql: string, params: readonly unknown[] = []): this {
		this.whereNodes.push({ kind: 'and', exists: { sql, params, not: true } });

		return this;
	}

	offset(offset: number): this {
		this.queryOptions = { ...this.queryOptions, offset };

		return this;
	}

	join(left: `${string}.${string}`, right: `${string}.${string}`): this {
		return this.addJoin('inner', left, right);
	}

	leftJoin(left: `${string}.${string}`, right: `${string}.${string}`): this {
		return this.addJoin('left', left, right);
	}

	groupBy(groupBy: QueryOptions<TEntity>['groupBy']): this {
		this.queryOptions = { ...this.queryOptions, groupBy };

		return this;
	}

	having(having: QueryWhere<TEntity>): this {
		this.queryOptions = { ...this.queryOptions, having };

		return this;
	}

	withHasMany<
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
	): this {
		const related = this.relatedBinding(childTable);

		this.eagerLoads.push(
			keyedEagerLoad(
				as,
				(current) => current.localKey,
				true,
				{ relation, options },
				(_plan, rows, state) => loadHasMany(related, rows, state.relation, state.options),
			),
		);

		return this;
	}

	withBelongsTo<
		TParent extends object,
		ForeignKey extends keyof TEntity & string,
		OwnerKey extends keyof TParent & string,
		Alias extends string,
	>(
		as: Alias,
		relation: BelongsToRelation<TEntity, TParent, ForeignKey, OwnerKey>,
		parentTable: TableQuery<TParent, OwnerKey>,
		options: Omit<QueryOptions<TParent>, 'where'> = {},
	): this {
		const related = this.relatedBinding(parentTable);

		this.eagerLoads.push(
			keyedEagerLoad(
				as,
				(current) => current.foreignKey,
				false,
				{ relation, options },
				(plan, rows, state) =>
					loadBelongsTo(plan.#binding, rows, state.relation, related, state.options),
			),
		);

		return this;
	}

	withMorphMany<
		TChild extends object,
		LocalKey extends keyof TEntity & string,
		MorphTypeKey extends keyof TChild & string,
		MorphIdKey extends keyof TChild & string,
		Alias extends string,
		ChildKey extends keyof TChild & string = keyof TChild & string,
	>(
		as: Alias,
		relation: MorphManyRelation<TEntity, TChild, LocalKey, MorphTypeKey, MorphIdKey>,
		childTable: TableQuery<TChild, ChildKey>,
		options: Omit<QueryOptions<TChild>, 'where'> = {},
	): this {
		const related = this.relatedBinding(childTable);

		this.eagerLoads.push(
			keyedEagerLoad(
				as,
				(current) => current.localKey,
				true,
				{ relation, options },
				(_plan, rows, state) => loadMorphMany(related, rows, state.relation, state.options),
			),
		);

		return this;
	}

	withMorphOne<
		TChild extends object,
		LocalKey extends keyof TEntity & string,
		MorphTypeKey extends keyof TChild & string,
		MorphIdKey extends keyof TChild & string,
		Alias extends string,
		ChildKey extends keyof TChild & string = keyof TChild & string,
	>(
		as: Alias,
		relation: MorphOneRelation<TEntity, TChild, LocalKey, MorphTypeKey, MorphIdKey>,
		childTable: TableQuery<TChild, ChildKey>,
		options: Omit<QueryOptions<TChild>, 'where'> = {},
	): this {
		const related = this.relatedBinding(childTable);

		this.eagerLoads.push(
			keyedEagerLoad(
				as,
				(current) => current.localKey,
				false,
				{ relation, options },
				(_plan, rows, state) => loadMorphOne(related, rows, state.relation, state.options),
			),
		);

		return this;
	}

	withMorphTo<
		TParent extends object,
		MorphTypeKey extends keyof TEntity & string,
		MorphIdKey extends keyof TEntity & string,
		Alias extends string,
		OwnerKey extends keyof TParent & string = keyof TParent & string,
	>(
		as: Alias,
		relation: MorphToRelation<TEntity, MorphTypeKey, MorphIdKey>,
		tablesByType: ReadonlyMap<string, TableQuery<TParent, OwnerKey>>,
		options: Omit<QueryOptions<TParent>, 'where'> = {},
		optionsByType?: ReadonlyMap<string, QueryOptions<TParent>>,
	): this {
		getBindingPorts(this.#binding).assertActive();

		const bindings = this.relatedBindings(tablesByType);

		type State = {
			relation: typeof relation;
			options: typeof options;
			optionsByType: typeof optionsByType;
		};

		const eagerLoad = (state: State): EagerLoad<TEntity, PrimaryKey> => ({
			snapshot: () =>
				eagerLoad({
					relation: snapshotQueryPlan(state.relation),
					options: snapshotQueryPlan(state.options),
					optionsByType: snapshotQueryPlan(state.optionsByType),
				}),
			hydrate: (plan, rows, result) =>
				plan.hydrateMorphTo(
					rows,
					result,
					as,
					bindings,
					state.relation,
					(type) => state.optionsByType?.get(type) ?? state.options,
				),
		});

		this.eagerLoads.push(eagerLoad({ relation, options, optionsByType }));

		return this;
	}

	withBelongsToMany<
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
	): this {
		const related = this.relatedBinding(relatedTable);

		this.eagerLoads.push(
			keyedEagerLoad(
				as,
				(current) => current.parentKey,
				true,
				{ relation, options },
				(plan, rows, state) =>
					loadBelongsToMany(plan.#binding, rows, state.relation, related, state.options),
			),
		);

		return this;
	}

	withHasManyThrough<
		TFar extends object,
		LocalKey extends keyof TEntity & string,
		SecondKey extends keyof TFar & string,
		Alias extends string,
		FarKey extends keyof TFar & string = keyof TFar & string,
	>(
		as: Alias,
		relation: HasManyThroughRelation<TEntity, TFar, LocalKey, string, string, SecondKey>,
		farTable: TableQuery<TFar, FarKey>,
		options: Omit<QueryOptions<TFar>, 'where'> = {},
	): this {
		const related = this.relatedBinding(farTable);

		this.eagerLoads.push(
			keyedEagerLoad(
				as,
				(current) => current.localKey,
				true,
				{ relation, options },
				(_plan, rows, state) => loadHasManyThrough(related, rows, state.relation, state.options),
			),
		);

		return this;
	}

	withTrashed(): this {
		this.queryOptions = { ...this.queryOptions, withTrashed: true };

		return this;
	}

	onlyTrashed(): this {
		this.queryOptions = { ...this.queryOptions, onlyTrashed: true };

		return this;
	}

	findById(id: TEntity[PrimaryKey]): Promise<(TEntity & LoadedRow) | null> {
		return this.runTerminal([id], async (plan, id) => {
			const row = await findRowById(plan.#binding, id, plan.buildOptions());

			if (!row) {
				return null;
			}

			const [attached] = await plan.attach([row]);

			return attached ?? null;
		});
	}

	findByIdOrThrow(
		id: TEntity[PrimaryKey],
		errorFactory?: ErrorFactory<TEntity[PrimaryKey]>,
	): Promise<TEntity> {
		return this.runTerminal([id, errorFactory], async (plan, id, errorFactory) => {
			const row = await findRowByIdOrThrow(plan.#binding, id, errorFactory, plan.buildOptions());

			const [attached] = await plan.attach([row]);

			return attached ?? row;
		});
	}

	findByIds(ids: readonly TEntity[PrimaryKey][]): Promise<Array<TEntity & LoadedRow>> {
		return this.runTerminal([ids], async (plan, ids) => {
			const rows = await findRowsByIds(plan.#binding, ids, plan.buildOptions());

			return plan.attach(rows);
		});
	}

	upsert(
		values: MutationValues<TEntity>,
		conflictColumns: readonly (keyof TEntity & string)[],
		updateColumns?: readonly (keyof TEntity & string)[],
		options?: { readonly insertOnlyColumns?: readonly (keyof TEntity & string)[] },
	): Promise<TEntity | null> {
		return this.runWrite(
			[values, conflictColumns, updateColumns, options],
			(values, conflictColumns, updateColumns, options) =>
				upsertRow(
					this.#binding,
					values,
					conflictColumns,
					updateColumns,
					options?.insertOnlyColumns,
				),
		);
	}

	incrementById(
		id: TEntity[PrimaryKey],
		column: keyof TEntity & string,
		amount = 1,
		extra: UpdateValues<TEntity, PrimaryKey> = {},
		scope?: QueryOptions<TEntity>,
	): Promise<TEntity | null> {
		return this.runWrite([id, column, amount, extra, scope], (id, column, amount, extra, scope) =>
			incrementRowById(this.#binding, id, column, amount, extra, scope),
		);
	}

	decrementById(
		id: TEntity[PrimaryKey],
		column: keyof TEntity & string,
		amount = 1,
		extra: UpdateValues<TEntity, PrimaryKey> = {},
	): Promise<TEntity | null> {
		return this.incrementById(id, column, -amount, extra);
	}

	create(values: MutationValues<TEntity>): Promise<TEntity> {
		return this.runWrite([values], (values) => createRow(this.#binding, values));
	}

	insertMany(rows: readonly MutationValues<TEntity>[]): Promise<number> {
		return this.runWrite([rows], (rows) => insertRows(this.#binding, rows));
	}

	updateById(
		id: TEntity[PrimaryKey],
		changes: UpdateValues<TEntity, PrimaryKey>,
	): Promise<TEntity | null> {
		return this.runWrite([id, changes], (id, changes) => updateRowById(this.#binding, id, changes));
	}

	updateByIdOrThrow(
		id: TEntity[PrimaryKey],
		changes: UpdateValues<TEntity, PrimaryKey>,
		errorFactory?: ErrorFactory<TEntity[PrimaryKey]>,
	): Promise<TEntity> {
		return this.runWrite([id, changes, errorFactory], (id, changes, errorFactory) =>
			updateRowByIdOrThrow(this.#binding, id, changes, errorFactory),
		);
	}

	deleteById(id: TEntity[PrimaryKey]): Promise<boolean> {
		return this.runWrite([id], (id) => deleteRowById(this.#binding, id));
	}

	softDeleteById(id: TEntity[PrimaryKey]): Promise<boolean> {
		return this.runWrite(
			[id],
			async (id) => (await softDeleteReturning(this.#binding, id)) !== null,
		);
	}

	forceDeleteById(id: TEntity[PrimaryKey]): Promise<boolean> {
		return this.runWrite([id], (id) => forceDeleteRowById(this.#binding, id));
	}

	restoreById(id: TEntity[PrimaryKey]): Promise<TEntity | null> {
		return this.runWrite([id], (id) => restoreRowById(this.#binding, id));
	}

	update(changes: UpdateValues<TEntity, PrimaryKey>): Promise<number> {
		return this.runTerminal([changes], async (plan, changes) => {
			plan.assertMutationQuery();

			return executeConditionalWrite(plan.#binding, 'update', changes, plan.buildOptions());
		});
	}

	updateReturning<K extends keyof TEntity & string>(
		changes: UpdateValues<TEntity, PrimaryKey>,
		...columns: K[]
	): Promise<Pick<TEntity, K>[]> {
		return this.runTerminal([changes, columns], async (plan, changes, columns) => {
			plan.assertMutationQuery();

			return updateRowsWhereReturning(plan.#binding, changes, columns, plan.buildOptions());
		});
	}

	delete(): Promise<number> {
		return this.runTerminal([], async (plan) => {
			plan.assertMutationQuery();

			return executeConditionalWrite(plan.#binding, 'delete', {}, plan.buildOptions());
		});
	}

	private assertMutationQuery(): void {
		if (this.eagerLoads.length) {
			throw new Error('Conditional writes do not support eager loading.');
		}

		if (this.protectedWhere.length) {
			assertRestrictedWrite(
				this.#binding.dialect,
				this.#binding.table.name,
				this.whereClause ?? {},
				this.whereNodes,
			);
		}
	}

	get(): Promise<Array<TEntity & LoadedRow>> {
		return this.runTerminal([], async (plan) => {
			const rows = await findAllRows(plan.#binding, plan.buildOptions());

			return await plan.attach(rows);
		});
	}

	first(): Promise<(TEntity & LoadedRow) | null> {
		return this.runTerminal([], async (plan) => {
			const rows = await findAllRows(plan.#binding, {
				...plan.buildOptions(),
				limit: 1,
			});

			const attached = await plan.attach(rows);

			return attached[0] ?? null;
		});
	}

	sum(column: keyof TEntity & string): Promise<NumericAggregateValue> {
		return this.runTerminal([column], (plan, column) =>
			aggregateColumn(plan.#binding, 'SUM', column, plan.buildOptions()),
		);
	}

	avg(column: keyof TEntity & string): Promise<NumericAggregateValue> {
		return this.runTerminal([column], (plan, column) =>
			aggregateColumn(plan.#binding, 'AVG', column, plan.buildOptions()),
		);
	}

	min(column: keyof TEntity & string): Promise<ScalarAggregateValue> {
		return this.runTerminal([column], (plan, column) =>
			aggregateColumn(plan.#binding, 'MIN', column, plan.buildOptions()),
		);
	}

	max(column: keyof TEntity & string): Promise<ScalarAggregateValue> {
		return this.runTerminal([column], (plan, column) =>
			aggregateColumn(plan.#binding, 'MAX', column, plan.buildOptions()),
		);
	}

	countGroupedBy<K extends keyof TEntity & string>(
		column: K,
	): Promise<Array<{ value: TEntity[K] | null; count: number }>> {
		return this.runTerminal([column], (plan, column) =>
			countRowsGroupedBy(plan.#binding, column, plan.buildOptions()),
		);
	}

	sumBy<K extends keyof TEntity & string>(
		groupColumn: K,
		column: keyof TEntity & string,
	): Promise<Array<{ value: TEntity[K] | null; sum: string | null }>> {
		return this.runTerminal([groupColumn, column], async (plan, groupColumn, column) => {
			if (plan.eagerLoads.length) {
				throw new TypeError('Grouped sums do not support eager loading.');
			}

			return sumRowsBy(plan.#binding, groupColumn, column, plan.buildOptions());
		});
	}

	count(): Promise<number> {
		return this.runTerminal([], async (plan) => {
			return await countRows(plan.#binding, plan.buildOptions());
		});
	}

	exists(): Promise<boolean> {
		return this.runTerminal([], async (plan) => {
			const rows = await findAllRows(plan.#binding, { ...plan.buildOptions(), limit: 1 });

			return rows.length > 0;
		});
	}

	pluck<K extends keyof TEntity & string>(column: K): Promise<Array<TEntity[K]>>;
	pluck<K extends keyof TEntity & string, KK extends keyof TEntity & string>(
		column: K,
		keyBy: KK,
	): Promise<Map<TEntity[KK], TEntity[K]>>;
	pluck<K extends keyof TEntity & string>(
		column: K,
		keyBy?: keyof TEntity & string,
	): Promise<Array<TEntity[K]> | Map<TEntity[keyof TEntity & string], TEntity[K]>> {
		return this.runTerminal([column, keyBy], async (plan, column, keyBy) => {
			const rows = await findAllRows(plan.#binding, {
				...plan.buildOptions(),
				select: uniqueColumnSelect(
					plan.#binding.table.name,
					keyBy === undefined || keyBy === column ? [column] : [column, keyBy],
				),
			});

			if (keyBy === undefined) {
				return projectPluck(rows, column);
			}

			return projectPluck(rows, column, keyBy);
		});
	}

	value<K extends keyof TEntity & string>(column: K): Promise<TEntity[K] | null> {
		return this.runTerminal([column], async (plan, column) => {
			const rows = await findAllRows(plan.#binding, {
				...plan.buildOptions(),
				select: uniqueColumnSelect(plan.#binding.table.name, [column]),
				limit: 1,
			});

			const row = rows[0];

			if (row === undefined) {
				return null;
			}

			return row[column];
		});
	}

	/** Plain selected records, never complete entities or hydrated models. */
	project<K extends keyof TEntity & string>(
		columns: readonly K[],
		limit?: number,
	): Promise<Array<Pick<TEntity, K>>> {
		return this.runTerminal([columns, limit], async (plan, columns, limit) => {
			if (columns.length === 0) {
				throw new RangeError('A projection requires at least one column.');
			}

			const table = plan.#binding.table;

			for (const column of columns) {
				if (!table.columns.includes(column)) {
					throw new TypeError(`Unknown projection column: ${column}`);
				}
			}

			return await findAllRows(plan.#binding, {
				...plan.buildOptions(),
				...(limit === undefined ? {} : { limit }),
				select: uniqueColumnSelect(table.name, columns),
			});
		});
	}

	attachToRows(rows: readonly TEntity[]): Promise<Array<TEntity & LoadedRow>> {
		return this.runTerminal([rows], async (plan, rows) => {
			return await plan.attach(rows);
		});
	}

	paginate(options: { page: number; perPage: number }): Promise<PaginatedResult<TEntity>> {
		return this.runTerminal([options], async (plan, options) => {
			const page = await paginateRows(plan.#binding, {
				...plan.buildOptions(),
				page: options.page,
				perPage: options.perPage,
			});

			return { ...page, data: await plan.attach(page.data) };
		});
	}

	chunk(
		count: number,
		// biome-ignore lint/suspicious/noConfusingVoidType: callbacks may return nothing (`async () => {}`) to keep going.
		callback: (rows: Array<TEntity & LoadedRow>) => Promise<boolean | void>,
	): Promise<void> {
		return this.runTerminal([count, callback], async (plan, count, callback) => {
			await chunkRows(
				plan.#binding,
				count,
				async (rows) => callback(await plan.attach(rows)),
				plan.buildOptions(),
			);
		});
	}

	chunkById(
		count: number,
		// biome-ignore lint/suspicious/noConfusingVoidType: callbacks may return nothing to continue.
		callback: (rows: Array<TEntity & LoadedRow>) => boolean | void | Promise<boolean | void>,
	): Promise<void> {
		return this.runTerminal([count, callback], async (plan, count, callback) => {
			await chunkRowsById(
				plan.#binding,
				count,
				async (rows) => ((await callback(await plan.attach(rows))) === false ? false : undefined),
				plan.buildOptions(),
			);
		});
	}

	lazy(count = 1000): AsyncGenerator<TEntity & LoadedRow> {
		const binding = this.#binding;

		getBindingPorts(binding).assertActive();
		const plan = this.snapshot();

		const batches = iterateRowChunks(binding, count, plan.buildOptions());

		return (async function* () {
			for (;;) {
				const next = await binding.run(() => batches.next());

				if (next.done) {
					return;
				}

				yield* await binding.run(() => plan.attach(next.value));
			}
		})();
	}

	cursorPaginate(options: {
		perPage: number;
		cursor?: TEntity[PrimaryKey];
		cursorColumn?: PrimaryKey;
		direction?: 'asc' | 'desc';
	}) {
		return this.runTerminal([options], async (plan, options) => {
			const page = await cursorPaginateRows(plan.#binding, {
				...plan.buildOptions(),
				...options,
			});

			return { ...page, data: await plan.attach(page.data) };
		});
	}

	keysetPaginate(options: KeysetOptions<TEntity>) {
		return this.runTerminal([options], async (plan, options) => {
			const page = await keysetPaginateRows(plan.#binding, {
				...plan.buildOptions(),
				...options,
			});

			return { ...page, data: await plan.attach(page.data) };
		});
	}

	projectKeyset<K extends keyof TEntity & string>(
		columns: readonly K[],
		options: KeysetOptions<TEntity>,
	) {
		return this.runTerminal([columns, options], async (plan, columns, options) => {
			if (
				!columns.length ||
				columns.some((column) => !plan.#binding.table.columns.includes(column))
			) {
				throw new TypeError('Keyset projections require declared columns.');
			}

			const page = await keysetPaginateRows(plan.#binding, {
				...plan.buildOptions(),
				...options,
				select: uniqueColumnSelect(plan.#binding.table.name, columns),
			});

			const data: Array<Pick<TEntity, K>> = page.data;

			return { ...page, data };
		});
	}

	findByHasManyRelation<
		TParent extends object,
		LocalKey extends keyof TParent & string,
		ForeignKey extends keyof TEntity & string,
	>(
		relation: HasManyRelation<TParent, TEntity, LocalKey, ForeignKey>,
		parentId: TParent[LocalKey],
		options: Omit<QueryOptions<TEntity>, 'where'> = {},
	): Promise<TEntity[]> {
		return this.runInputs([relation, parentId, options], (relation, parentId, options) =>
			findRowsWhere(this.#binding, keyWhere<TEntity>({ [relation.foreignKey]: parentId }), options),
		);
	}

	loadHasManyForParents<
		TParent extends object,
		LocalKey extends keyof TParent & string,
		ForeignKey extends keyof TEntity & string,
	>(
		parents: readonly TParent[],
		relation: HasManyRelation<TParent, TEntity, LocalKey, ForeignKey>,
		options: Omit<QueryOptions<TEntity>, 'where'> = {},
	): Promise<Map<TParent[LocalKey], TEntity[]>> {
		return this.runInputs([parents, relation, options], (parents, relation, options) =>
			loadHasMany(this.#binding, parents, relation, options),
		);
	}

	findHasManyThrough<
		TParent extends object,
		LocalKey extends keyof TParent & string,
		FirstKey extends string,
		SecondLocalKey extends string,
		SecondKey extends keyof TEntity & string,
	>(
		parentId: unknown,
		relation: HasManyThroughRelation<
			TParent,
			TEntity,
			LocalKey,
			FirstKey,
			SecondLocalKey,
			SecondKey
		>,
		options: QueryOptions<TEntity> = {},
	): Promise<TEntity[]> {
		return this.runInputs([parentId, relation, options], (parentId, relation, options) =>
			findHasManyThrough(this.#binding, parentId, relation, options),
		);
	}

	loadHasManyThroughForParents<
		TParent extends object,
		LocalKey extends keyof TParent & string,
		FirstKey extends string,
		SecondLocalKey extends string,
		SecondKey extends keyof TEntity & string,
	>(
		parents: readonly TParent[],
		relation: HasManyThroughRelation<
			TParent,
			TEntity,
			LocalKey,
			FirstKey,
			SecondLocalKey,
			SecondKey
		>,
		options: QueryOptions<TEntity> = {},
	): Promise<Map<TParent[LocalKey], TEntity[]>> {
		return this.runInputs([parents, relation, options], (parents, relation, options) =>
			loadHasManyThrough(this.#binding, parents, relation, options),
		);
	}

	loadBelongsToForParents<
		TChild extends object,
		TParent extends object,
		ForeignKey extends keyof TChild & string,
		OwnerKey extends keyof TParent & string,
	>(
		children: readonly TChild[],
		relation: BelongsToRelation<TChild, TParent, ForeignKey, OwnerKey>,
		parentTable: TableQuery<TParent, OwnerKey>,
		options: Omit<QueryOptions<TParent>, 'where'> = {},
	): Promise<Map<TChild[ForeignKey], TParent>> {
		return this.runInputs(
			[children, relation, parentTable, options],
			(children, relation, parentTable, options) =>
				loadBelongsTo(this.#binding, children, relation, getTableBinding(parentTable), options),
		);
	}

	loadMorphManyForParents<
		TParent extends object,
		LocalKey extends keyof TParent & string,
		MorphTypeKey extends keyof TEntity & string,
		MorphIdKey extends keyof TEntity & string,
	>(
		parents: readonly TParent[],
		relation: MorphManyRelation<TParent, TEntity, LocalKey, MorphTypeKey, MorphIdKey>,
		options: Omit<QueryOptions<TEntity>, 'where'> = {},
	): Promise<Map<TParent[LocalKey], TEntity[]>> {
		return this.runInputs([parents, relation, options], (parents, relation, options) =>
			loadMorphMany(this.#binding, parents, relation, options),
		);
	}

	loadMorphOneForParents<
		TParent extends object,
		LocalKey extends keyof TParent & string,
		MorphTypeKey extends keyof TEntity & string,
		MorphIdKey extends keyof TEntity & string,
	>(
		parents: readonly TParent[],
		relation: MorphOneRelation<TParent, TEntity, LocalKey, MorphTypeKey, MorphIdKey>,
		options: Omit<QueryOptions<TEntity>, 'where'> = {},
	): Promise<Map<TParent[LocalKey], TEntity | undefined>> {
		return this.runInputs([parents, relation, options], (parents, relation, options) =>
			loadMorphOne(this.#binding, parents, relation, options),
		);
	}

	loadMorphToForChildren<
		TChild extends object,
		TParent extends object,
		MorphTypeKey extends keyof TChild & string,
		MorphIdKey extends keyof TChild & string,
		OwnerKey extends keyof TParent & string,
	>(
		children: readonly TChild[],
		relation: MorphToRelation<TChild, MorphTypeKey, MorphIdKey>,
		tablesByType: ReadonlyMap<string, TableQuery<TParent, OwnerKey>>,
		options: Omit<QueryOptions<TParent>, 'where'> = {},
	): Promise<Map<TChild[MorphIdKey], TParent>> {
		return this.runInputs(
			[children, relation, tablesByType, options],
			(children, relation, tablesByType, options) =>
				loadMorphTo(this.#binding, children, relation, this.relatedBindings(tablesByType), options),
		);
	}

	loadBelongsToManyForParents<
		TParent extends object,
		TRelated extends object,
		Pivot extends object,
		ParentKey extends keyof TParent & string,
		RelatedKey extends keyof TRelated & string,
		ForeignPivotKey extends keyof Pivot & string,
		RelatedPivotKey extends keyof Pivot & string,
	>(
		parents: readonly TParent[],
		relation: BelongsToManyRelation<
			TParent,
			TRelated,
			Pivot,
			ParentKey,
			RelatedKey,
			ForeignPivotKey,
			RelatedPivotKey
		>,
		relatedTable: TableQuery<TRelated, RelatedKey>,
		options: Omit<QueryOptions<TRelated>, 'where'> = {},
	): Promise<Map<TParent[ParentKey], TRelated[]>> {
		return this.runInputs(
			[parents, relation, relatedTable, options],
			(parents, relation, relatedTable, options) =>
				loadBelongsToMany(this.#binding, parents, relation, getTableBinding(relatedTable), options),
		);
	}

	clone(): TableQuery<TEntity, PrimaryKey> {
		return this.snapshot();
	}

	/** Compiled query filters for batched relationship loaders. */
	getOptions(): QueryOptions<TEntity> {
		return snapshotQueryPlan(this.buildOptions());
	}

	private relatedBinding<R extends object, K extends keyof R & string>(
		query: TableQuery<R, K>,
	): TableBinding<R, K> {
		const related = getTableBinding(query);

		assertRelatedTable(this.#binding, related);

		return related;
	}

	private relatedBindings<R extends object, K extends keyof R & string>(
		tables: ReadonlyMap<string, TableQuery<R, K>>,
	): ReadonlyMap<string, TableBinding<R, K>> {
		return new Map([...tables].map(([type, query]) => [type, this.relatedBinding(query)]));
	}

	private snapshot(): TableQuery<TEntity, PrimaryKey> {
		const plan = new TableQuery(
			this.#binding,
			this.whereClause && snapshotQueryPlan(this.whereClause),
			snapshotQueryPlan(this.queryOptions),
		);

		plan.whereNodes.push(...snapshotQueryPlan(this.whereNodes));
		plan.protectedWhere.push(...snapshotQueryPlan(this.protectedWhere));
		// Each eager load snapshots its metadata and keeps its authorized binding.
		for (const load of this.eagerLoads) {
			plan.eagerLoads.push(load.snapshot());
		}

		return plan;
	}

	private runWrite<A extends unknown[], V>(
		args: [...A],
		work: (...args: A) => V | Promise<V>,
	): Promise<V> {
		return this.runInputs(args, work, () => {
			if (
				(this.whereClause && Object.keys(this.whereClause).length) ||
				this.whereNodes.length ||
				this.protectedWhere.length ||
				Object.keys(this.queryOptions).length ||
				this.eagerLoads.length
			) {
				throw new TypeError(
					'By-key writes and inserts require a fresh table query. Apply filters with update() or delete().',
				);
			}
		});
	}

	private runInputs<A extends unknown[], V>(
		args: [...A],
		work: (...args: A) => V | Promise<V>,
		prepare?: () => void,
	): Promise<V> {
		const binding = this.#binding;

		const run = ormTerminalRun(this, binding.run, getBindingPorts(binding).assertActive);

		let inputs: [...A];

		try {
			getBindingPorts(binding).assertActive();
			prepare?.();
			inputs = snapshotQueryPlan(args);
		} catch (error) {
			return run(() => {
				throw error;
			});
		}

		return run(() => work(...inputs));
	}

	private runTerminal<A extends unknown[], V>(
		args: [...A],
		work: (plan: TableQuery<TEntity, PrimaryKey>, ...args: A) => V | Promise<V>,
	): Promise<V> {
		let plan: TableQuery<TEntity, PrimaryKey>;

		return this.runInputs(
			args,
			(...inputs) => work(plan, ...inputs),
			() => {
				plan = this.snapshot();
			},
		);
	}

	private buildOptions(): QueryOptions<TEntity> & {
		whereNodes?: WhereNode<TEntity>[];
	} {
		if (this.protectedWhere.length === 0) {
			return {
				...this.queryOptions,
				where: this.whereClause ?? {},
				whereNodes: this.whereNodes,
			};
		}

		return {
			...this.queryOptions,
			where: {},
			whereNodes: [...this.protectedWhere, { kind: 'and', group: [...this.whereNodes] }],
		};
	}

	private addJoin(
		type: QueryJoin['type'],
		left: `${string}.${string}`,
		right: `${string}.${string}`,
	): this {
		const leftRef = parseQualifiedColumn(left);

		const rightRef = parseQualifiedColumn(right);

		const table = rightRef.table;

		const joins = this.queryOptions.joins ?? [];

		const existing = joins.find((join) => join.table === table && join.type === type);

		if (existing) {
			existing.on.push({ left: leftRef, right: rightRef });

			return this;
		}

		this.queryOptions = {
			...this.queryOptions,
			joins: [
				...joins,
				{
					type,
					table,
					on: [{ left: leftRef, right: rightRef }],
				},
			],
		};

		return this;
	}

	private async attach(rows: readonly TEntity[]): Promise<Array<TEntity & LoadedRow>> {
		// A fresh plain copy of each row, open to the eager-loaded aliases set below.
		const open: LoadedRow = {};

		const result = rows.map((row) => ({ ...open, ...row }));

		if (result.length === 0 || this.eagerLoads.length === 0) {
			return result;
		}

		await Promise.all(this.eagerLoads.map((load) => load.hydrate(this, rows, result)));

		return result;
	}

	private async hydrateMorphTo<
		TParent extends object,
		MorphTypeKey extends keyof TEntity & string,
		MorphIdKey extends keyof TEntity & string,
		OwnerKey extends keyof TParent & string,
	>(
		rows: readonly TEntity[],
		result: Array<TEntity & LoadedRow>,
		as: string,
		bindings: ReadonlyMap<string, TableBinding<TParent, OwnerKey>>,
		relation: MorphToRelation<TEntity, MorphTypeKey, MorphIdKey>,
		optionsFor: (type: string) => Omit<QueryOptions<TParent>, 'where'>,
	): Promise<void> {
		// An ID is only unique within its morph type. Partition once before
		// batching so filtered/missing targets cannot borrow another type's row.
		type Partition = {
			binding: TableBinding<TParent, OwnerKey>;
			rows: TEntity[];
			targets: Array<TEntity & LoadedRow>;
		};

		const partitions = new Map<string, Partition>();

		rows.forEach((row, index) => {
			const type = String(row[relation.morphTypeKey]);

			const target = result[index];

			const binding = bindings.get(type);

			if (!target || !binding) {
				return;
			}

			const partition: Partition = partitions.get(type) ?? { binding, rows: [], targets: [] };

			partition.rows.push(row);
			partition.targets.push(target);
			partitions.set(type, partition);
		});
		await Promise.all(
			[...partitions.entries()].map(async ([type, partition]) => {
				const grouped = await loadMorphTo(
					this.#binding,
					partition.rows,
					relation,
					new Map([[type, partition.binding]]),
					optionsFor(type),
				);

				for (const row of partition.targets) {
					setLoaded(row, as, getByRelationKey(grouped, row[relation.morphIdKey]));
				}
			}),
		);
	}
}

export { projectPluck, uniqueColumnSelect } from './pluck.ts';
export { TableQuery, getTableBinding, snapshotTableQuery };
