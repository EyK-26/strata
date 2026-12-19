import type { RepositoryDefinition } from '@getstrata/core/database/definitions';

import { delegateOrmTerminal, getBindingPorts, ormTerminalRun } from '#strata-orm-internal';

import type { KeysetOptions, PaginatedResult } from '../pagination/index.ts';

import BaseRepository, { getRepositoryBinding } from './baseRepository.ts';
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
import { iterateRowChunks } from './repositoryReads.ts';
import type {
	QueryFilterValue,
	QueryJoin,
	QueryLockOptions,
	QueryOptions,
	QueryWhere,
	UpdateValues,
} from './types.ts';
import { WhereBuilder, type WhereNode } from './whereBuilder.ts';

type LoadedRow = Record<string, unknown>;

type RelatedDefinition<R extends object, K extends keyof R & string> = RepositoryDefinition<
	R,
	K,
	BaseRepository<R, K>
>;

/**
 * One registered eager load. Each registration closes over its own typed relation,
 * options and related repository definition, so the heterogeneous related row types
 * are never erased into shared storage.
 */
type EagerLoad<TEntity extends object, PrimaryKey extends keyof TEntity & string> = {
	/** A detached copy: relation metadata and options are snapshotted; definitions keep identity. */
	snapshot(): EagerLoad<TEntity, PrimaryKey>;
	hydrate(
		plan: RepositoryQuery<TEntity, PrimaryKey>,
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

/** A filter on one column, typed through the open string-keyed half of QueryWhere. */
function columnWhere<TEntity>(column: string, value: QueryFilterValue): QueryWhere<TEntity> {
	const where: Partial<Record<string, QueryFilterValue>> = { [column]: value };

	return where;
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
		plan: RepositoryQuery<TEntity, PrimaryKey>,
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

let snapshotRepositoryQuery: <R extends object, K extends keyof R & string>(
	query: RepositoryQuery<R, K>,
) => RepositoryQuery<R, K>;

class RepositoryQuery<TEntity extends object, PrimaryKey extends keyof TEntity & string> {
	static {
		snapshotRepositoryQuery = <R extends object, K extends keyof R & string>(
			query: RepositoryQuery<R, K>,
		): RepositoryQuery<R, K> => {
			getBindingPorts(getRepositoryBinding(query.repository)).assertActive();

			return query.snapshot();
		};
	}

	private readonly eagerLoads: EagerLoad<TEntity, PrimaryKey>[] = [];
	private readonly whereNodes: WhereNode<TEntity>[] = [];
	private readonly protectedWhere: WhereNode<TEntity>[] = [];

	constructor(
		private readonly repository: BaseRepository<TEntity, PrimaryKey>,
		private whereClause: QueryWhere<TEntity> = {},
		private queryOptions: Omit<QueryOptions<TEntity>, 'where'> = {},
	) {}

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

		if (Object.keys(this.whereClause).length > 0) {
			nodes.push({ kind: 'and', where: this.whereClause });
		}

		nodes.push(...this.whereNodes);

		if (nodes.length > 0) {
			this.protectedWhere.push({ kind: 'and', group: nodes });
		}

		this.whereClause = {};
		this.whereNodes.length = 0;

		return this;
	}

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
		return this.where(columnWhere<TEntity>(column, null));
	}

	whereNotNull(column: keyof TEntity & string): this {
		return this.where(columnWhere<TEntity>(column, op({ isNull: false })));
	}

	whereNotIn(column: keyof TEntity & string, values: readonly unknown[]): this {
		return this.where(columnWhere<TEntity>(column, membership(values, true)));
	}

	withSubqueryCount(alias: string, sql: string, params: readonly unknown[] = []): this {
		const table = this.repository.getTable();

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
		return this.where(columnWhere<TEntity>(column, membership(values)));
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
		childRepository: BaseRepository<TChild, ChildKey>,
		options: Omit<QueryOptions<TChild>, 'where'> = {},
	): this {
		const definition = this.relatedDefinition(childRepository);

		this.eagerLoads.push(
			keyedEagerLoad(
				as,
				(current) => current.localKey,
				true,
				{ relation, options },
				(plan, rows, state) =>
					plan
						.resolveRepository(definition)
						.loadHasManyForParents(rows, state.relation, state.options),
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
		parentRepository: BaseRepository<TParent, OwnerKey>,
		options: Omit<QueryOptions<TParent>, 'where'> = {},
	): this {
		const definition = this.relatedDefinition(parentRepository);

		this.eagerLoads.push(
			keyedEagerLoad(
				as,
				(current) => current.foreignKey,
				false,
				{ relation, options },
				(plan, rows, state) =>
					plan.repository.loadBelongsToForParents(
						rows,
						state.relation,
						plan.resolveRepository(definition),
						state.options,
					),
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
		childRepository: BaseRepository<TChild, ChildKey>,
		options: Omit<QueryOptions<TChild>, 'where'> = {},
	): this {
		const definition = this.relatedDefinition(childRepository);

		this.eagerLoads.push(
			keyedEagerLoad(
				as,
				(current) => current.localKey,
				true,
				{ relation, options },
				(plan, rows, state) =>
					plan
						.resolveRepository(definition)
						.loadMorphManyForParents(rows, state.relation, state.options),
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
	>(
		as: Alias,
		relation: MorphOneRelation<TEntity, TChild, LocalKey, MorphTypeKey, MorphIdKey>,
		childRepository: BaseRepository<TChild, keyof TChild & string>,
		options: Omit<QueryOptions<TChild>, 'where'> = {},
	): this {
		const definition = this.relatedDefinition(childRepository);

		this.eagerLoads.push(
			keyedEagerLoad(
				as,
				(current) => current.localKey,
				false,
				{ relation, options },
				(plan, rows, state) =>
					plan
						.resolveRepository(definition)
						.loadMorphOneForParents(rows, state.relation, state.options),
			),
		);

		return this;
	}

	withMorphTo<
		TParent extends object,
		MorphTypeKey extends keyof TEntity & string,
		MorphIdKey extends keyof TEntity & string,
		Alias extends string,
	>(
		as: Alias,
		relation: MorphToRelation<TEntity, MorphTypeKey, MorphIdKey>,
		repositoriesByType: ReadonlyMap<string, BaseRepository<TParent, keyof TParent & string>>,
		options: Omit<QueryOptions<TParent>, 'where'> = {},
		optionsByType?: ReadonlyMap<string, QueryOptions<TParent>>,
	): this {
		// Admits the owner session even when no morph types are registered.
		this.relatedDefinition(this.repository);

		const definitions = new Map(
			[...repositoriesByType].map(([type, repository]) => [
				type,
				this.relatedDefinition(repository),
			]),
		);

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
					definitions,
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
		relatedRepository: BaseRepository<TRelated, RelatedKey>,
		options: Omit<QueryOptions<TRelated>, 'where'> = {},
	): this {
		const definition = this.relatedDefinition(relatedRepository);

		this.eagerLoads.push(
			keyedEagerLoad(
				as,
				(current) => current.parentKey,
				true,
				{ relation, options },
				(plan, rows, state) =>
					plan.repository.loadBelongsToManyForParents(
						rows,
						state.relation,
						plan.resolveRepository(definition),
						state.options,
					),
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
		farRepository: BaseRepository<TFar, FarKey>,
		options: Omit<QueryOptions<TFar>, 'where'> = {},
	): this {
		const definition = this.relatedDefinition(farRepository);

		this.eagerLoads.push(
			keyedEagerLoad(
				as,
				(current) => current.localKey,
				true,
				{ relation, options },
				(plan, rows, state) =>
					plan
						.resolveRepository(definition)
						.loadHasManyThroughForParents(rows, state.relation, state.options),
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

	update(changes: UpdateValues<TEntity, PrimaryKey>): Promise<number> {
		return this.runTerminal([changes], async (plan, changes) => {
			plan.assertMutationQuery();

			return plan.repository.updateWhere(changes, plan.buildOptions());
		});
	}

	updateReturning<K extends keyof TEntity & string>(
		changes: UpdateValues<TEntity, PrimaryKey>,
		...columns: K[]
	): Promise<Pick<TEntity, K>[]> {
		return this.runTerminal([changes, columns], async (plan, changes, columns) => {
			plan.assertMutationQuery();

			return plan.repository.updateWhereReturning(changes, columns, plan.buildOptions());
		});
	}

	delete(): Promise<number> {
		return this.runTerminal([], async (plan) => {
			plan.assertMutationQuery();

			return plan.repository.deleteWhere(plan.buildOptions());
		});
	}

	private assertMutationQuery(): void {
		if (this.eagerLoads.length) {
			throw new Error('Conditional writes do not support eager loading.');
		}

		if (this.protectedWhere.length) {
			assertRestrictedWrite(
				getRepositoryBinding(this.repository).dialect,
				this.repository.getTable().name,
				this.whereClause,
				this.whereNodes,
			);
		}
	}

	get(): Promise<Array<TEntity & LoadedRow>> {
		return this.runTerminal([], async (plan) => {
			const rows = await delegateOrmTerminal(
				plan.repository,
				plan.repository.findAll,
				BaseRepository.prototype.findAll,
				plan.buildOptions(),
			);

			return await plan.attach(rows);
		});
	}

	first(): Promise<(TEntity & LoadedRow) | null> {
		return this.runTerminal([], async (plan) => {
			const rows = await delegateOrmTerminal(
				plan.repository,
				plan.repository.findAll,
				BaseRepository.prototype.findAll,
				{
					...plan.buildOptions(),
					limit: 1,
				},
			);

			const attached = await plan.attach(rows);

			return attached[0] ?? null;
		});
	}

	sumBy<K extends keyof TEntity & string>(
		groupColumn: K,
		column: keyof TEntity & string,
	): Promise<Array<{ value: TEntity[K] | null; sum: string | null }>> {
		return this.runTerminal([groupColumn, column], async (plan, groupColumn, column) => {
			if (plan.eagerLoads.length) {
				throw new TypeError('Grouped sums do not support eager loading.');
			}

			return plan.repository.sumBy(groupColumn, column, plan.buildOptions());
		});
	}

	count(): Promise<number> {
		return this.runTerminal([], async (plan) => {
			return await delegateOrmTerminal(
				plan.repository,
				plan.repository.count,
				BaseRepository.prototype.count,
				plan.buildOptions(),
			);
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
			const rows = await delegateOrmTerminal(
				plan.repository,
				plan.repository.findAll,
				BaseRepository.prototype.findAll,
				{
					...plan.buildOptions(),
					select: uniqueColumnSelect(
						plan.repository.getTable().name,
						keyBy === undefined || keyBy === column ? [column] : [column, keyBy],
					),
				},
			);

			if (keyBy === undefined) {
				return projectPluck(rows, column);
			}

			return projectPluck(rows, column, keyBy);
		});
	}

	value<K extends keyof TEntity & string>(column: K): Promise<TEntity[K] | null> {
		return this.runTerminal([column], async (plan, column) => {
			const rows = await delegateOrmTerminal(
				plan.repository,
				plan.repository.findAll,
				BaseRepository.prototype.findAll,
				{
					...plan.buildOptions(),
					select: uniqueColumnSelect(plan.repository.getTable().name, [column]),
					limit: 1,
				},
			);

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

			const table = plan.repository.getTable();

			for (const column of columns) {
				if (!table.columns.includes(column)) {
					throw new TypeError(`Unknown projection column: ${column}`);
				}
			}

			return await delegateOrmTerminal(
				plan.repository,
				plan.repository.findAll,
				BaseRepository.prototype.findAll,
				{
					...plan.buildOptions(),
					...(limit === undefined ? {} : { limit }),
					select: uniqueColumnSelect(table.name, columns),
				},
			);
		});
	}

	attachToRows(rows: readonly TEntity[]): Promise<Array<TEntity & LoadedRow>> {
		return this.runTerminal([rows], async (plan, rows) => {
			return await plan.attach(rows);
		});
	}

	paginate(options: { page: number; perPage: number }): Promise<PaginatedResult<TEntity>> {
		return this.runTerminal([options], async (plan, options) => {
			const page = await delegateOrmTerminal(
				plan.repository,
				plan.repository.paginate,
				BaseRepository.prototype.paginate,
				{
					...plan.buildOptions(),
					page: options.page,
					perPage: options.perPage,
				},
			);

			return { ...page, data: await plan.attach(page.data) };
		});
	}

	chunk(
		count: number,
		// biome-ignore lint/suspicious/noConfusingVoidType: callbacks may return nothing (`async () => {}`) to keep going.
		callback: (rows: Array<TEntity & LoadedRow>) => Promise<boolean | void>,
	): Promise<void> {
		return this.runTerminal([count, callback], async (plan, count, callback) => {
			await delegateOrmTerminal(
				plan.repository,
				plan.repository.chunk,
				BaseRepository.prototype.chunk,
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
			await delegateOrmTerminal(
				plan.repository,
				plan.repository.chunkById,
				BaseRepository.prototype.chunkById,
				count,
				async (rows) => ((await callback(await plan.attach(rows))) === false ? false : undefined),
				plan.buildOptions(),
			);
		});
	}

	lazy(count = 1000): AsyncGenerator<TEntity & LoadedRow> {
		const binding = getRepositoryBinding(this.repository);

		getBindingPorts(binding).assertActive();
		const plan = this.snapshot();

		const batches = iterateRowChunks(
			plan.repository.getTable(),
			count,
			plan.buildOptions(),
			(options) => plan.repository.findAll(options),
		);

		return (async function* () {
			for await (const rows of batches) {
				yield* await binding.run(() => plan.attach(rows));
			}
		})();
	}

	cursorPaginate(options: { perPage: number; cursor?: TEntity[PrimaryKey] }) {
		return this.runTerminal([options], async (plan, options) => {
			const page = await delegateOrmTerminal(
				plan.repository,
				plan.repository.cursorPaginate,
				BaseRepository.prototype.cursorPaginate,
				{
					...plan.buildOptions(),
					...options,
				},
			);

			return { ...page, data: await plan.attach(page.data) };
		});
	}

	keysetPaginate(options: KeysetOptions<TEntity>) {
		return this.runTerminal([options], async (plan, options) => {
			const page = await delegateOrmTerminal(
				plan.repository,
				plan.repository.keysetPaginate,
				BaseRepository.prototype.keysetPaginate,
				{
					...plan.buildOptions(),
					...options,
				},
			);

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
				columns.some((column) => !plan.repository.getTable().columns.includes(column))
			) {
				throw new TypeError('Keyset projections require declared columns.');
			}

			const page = await delegateOrmTerminal(
				plan.repository,
				plan.repository.keysetPaginate,
				BaseRepository.prototype.keysetPaginate,
				{
					...plan.buildOptions(),
					...options,
					select: uniqueColumnSelect(plan.repository.getTable().name, columns),
				},
			);

			const data: Array<Pick<TEntity, K>> = page.data;

			return { ...page, data };
		});
	}

	/** Compiled query filters for batched relationship loaders. */
	getOptions(): QueryOptions<TEntity> {
		return snapshotQueryPlan(this.buildOptions());
	}

	private relatedDefinition<R extends object, K extends keyof R & string>(
		repository: BaseRepository<R, K>,
	): RelatedDefinition<R, K> {
		const owner = getBindingPorts(getRepositoryBinding(this.repository));

		const related = getBindingPorts(getRepositoryBinding(repository));

		owner.assertActive();
		related.assertActive();

		if (
			owner.app !== related.app ||
			owner.pool !== related.pool ||
			owner.branch !== related.branch
		) {
			throw new TypeError('Eager repositories must belong to the exact same live session.');
		}

		return related.definition;
	}

	private resolveRepository<R extends object, K extends keyof R & string>(
		definition: RelatedDefinition<R, K>,
	): BaseRepository<R, K> {
		return getBindingPorts(getRepositoryBinding(this.repository)).repository(definition);
	}

	private snapshot(): RepositoryQuery<TEntity, PrimaryKey> {
		const plan = new RepositoryQuery(
			this.repository,
			snapshotQueryPlan(this.whereClause),
			snapshotQueryPlan(this.queryOptions),
		);

		plan.whereNodes.push(...snapshotQueryPlan(this.whereNodes));
		plan.protectedWhere.push(...snapshotQueryPlan(this.protectedWhere));
		// Definition identities are authority, and must never be copied as metadata:
		// each eager load snapshots only its relation metadata and options.
		for (const load of this.eagerLoads) {
			plan.eagerLoads.push(load.snapshot());
		}

		return plan;
	}

	private runTerminal<A extends unknown[], V>(
		args: [...A],
		work: (plan: RepositoryQuery<TEntity, PrimaryKey>, ...args: A) => V | Promise<V>,
	): Promise<V> {
		const binding = getRepositoryBinding(this.repository);

		const run = ormTerminalRun(this, binding.run, getBindingPorts(binding).assertActive);

		let plan: RepositoryQuery<TEntity, PrimaryKey>;

		let inputs: [...A];

		try {
			getBindingPorts(binding).assertActive();
			plan = this.snapshot();
			inputs = snapshotQueryPlan(args);
		} catch (error) {
			return run(() => {
				throw error;
			});
		}

		return run(() => work(plan, ...inputs));
	}

	private buildOptions(): QueryOptions<TEntity> & {
		whereNodes?: WhereNode<TEntity>[];
	} {
		if (this.protectedWhere.length === 0) {
			return {
				...this.queryOptions,
				where: this.whereClause,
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

		const table = type === 'inner' ? rightRef.table : rightRef.table;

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
	>(
		rows: readonly TEntity[],
		result: Array<TEntity & LoadedRow>,
		as: string,
		repositories: ReadonlyMap<string, RelatedDefinition<TParent, keyof TParent & string>>,
		relation: MorphToRelation<TEntity, MorphTypeKey, MorphIdKey>,
		optionsFor: (type: string) => Omit<QueryOptions<TParent>, 'where'>,
	): Promise<void> {
		// An ID is only unique within its morph type. Partition once before
		// batching so filtered/missing targets cannot borrow another type's row.
		type Partition = {
			repository: RelatedDefinition<TParent, keyof TParent & string>;
			rows: TEntity[];
			targets: Array<TEntity & LoadedRow>;
		};

		const partitions = new Map<string, Partition>();

		rows.forEach((row, index) => {
			const type = String(row[relation.morphTypeKey]);

			const target = result[index];

			const repository = repositories.get(type);

			if (!target || !repository) {
				return;
			}

			const partition: Partition = partitions.get(type) ?? { repository, rows: [], targets: [] };

			partition.rows.push(row);
			partition.targets.push(target);
			partitions.set(type, partition);
		});
		await Promise.all(
			[...partitions.entries()].map(async ([type, partition]) => {
				const grouped = await this.repository.loadMorphToForChildren(
					partition.rows,
					relation,
					new Map([[type, this.resolveRepository(partition.repository)]]),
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
export { RepositoryQuery, snapshotRepositoryQuery };
