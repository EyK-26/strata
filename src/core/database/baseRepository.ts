import type { RepositoryBinding } from '@getstrata/core/database/definitions';
import { withDatabaseErrorHandling } from '@getstrata/core/database/errors';

import {
	delegateOrmTerminal,
	getBindingPorts,
	ormTerminalRun,
	typedRepositoryDefinition,
} from '#strata-orm-internal';

import type {
	CursorPaginatedResult,
	KeysetCursor,
	KeysetOptions,
	PaginatedResult,
} from '../pagination/index.ts';

import { assertDeclaredColumns } from './queryClauses.ts';
import { assertIdentifierValue } from './queryExpression.ts';
import { snapshotQueryPlan } from './queryPlanSnapshot';
import { buildInsertManyQueries, insertedRowCount } from './queryWrite.ts';
import type {
	BelongsToManyRelation,
	BelongsToRelation,
	HasManyRelation,
	HasManyThroughRelation,
	MorphManyRelation,
	MorphOneRelation,
	MorphToRelation,
} from './relationships.ts';
import {
	aggregateColumn,
	countRowsGroupedBy,
	countRowsWhere,
	pluckNumbers,
	projectAverage,
	sumRowsBy,
} from './repositoryAggregates.ts';
import {
	createRepositoryPorts,
	type ErrorFactory,
	type ExtendedQueryOptions,
	keyWhere,
	type RepositoryPorts,
} from './repositoryPorts.ts';
import { RepositoryQuery } from './repositoryQuery.ts';
import {
	chunkRows,
	chunkRowsById,
	countRows,
	cursorPaginateRows,
	findAllRows,
	findRowByIdOrThrow,
	findRowsByIds,
	firstRowOrNull,
	iterateRowChunks,
	keysetPaginateRows,
	paginateRows,
} from './repositoryReads.ts';
import {
	findHasManyThrough,
	loadBelongsTo,
	loadBelongsToMany,
	loadHasMany,
	loadHasManyThrough,
	loadMorphMany,
	loadMorphOne,
	loadMorphTo,
} from './repositoryRelationLoaders.ts';
import {
	createRow,
	deleteRowById,
	executeConditionalWrite,
	forceDeleteRowById,
	incrementRowById,
	restoreRowById,
	softDeleteRowById,
	updateRowById,
	updateRowByIdOrThrow,
	updateRowsWhereReturning,
	upsertRow,
} from './repositoryWrites.ts';
import type { SqlDialect } from './sqlDialects';
import type { TableDefinition } from './table.ts';
import type {
	MutationValues,
	NumericAggregateValue,
	QueryOptions,
	QueryWhere,
	ScalarAggregateValue,
	UpdateValues,
} from './types.ts';
import type { WhereNode } from './whereBuilder.ts';

/**
 * Bound repository. This class owns the binding (#binding), the terminal-call
 * snapshot boundary (runTerminal) and the public/protected method surface; the
 * bodies live in responsibility modules that receive this instance's
 * RepositoryPorts: repositoryReads (rows and pagination), repositoryWrites,
 * repositoryAggregates and repositoryRelationLoaders.
 */

const RELATED_REPOSITORY = Symbol('relatedRepositoryDefinition');

let softDeleteReturning: <R extends object, K extends keyof R & string>(
	repository: BaseRepository<R, K>,
	id: R[K],
) => Promise<R | null>;

let getRepositoryBinding: <R extends object, K extends keyof R & string>(
	repository: BaseRepository<R, K>,
) => RepositoryBinding<R, K>;

class BaseRepository<TEntity extends object, PrimaryKey extends keyof TEntity & string> {
	readonly #binding: RepositoryBinding<TEntity, PrimaryKey>;
	readonly #ports: RepositoryPorts<TEntity, PrimaryKey>;
	protected readonly table: TableDefinition<TEntity, PrimaryKey>;

	constructor(binding: RepositoryBinding<TEntity, PrimaryKey>) {
		getBindingPorts(binding).assertActive();
		this.#binding = binding;
		this.table = binding.table;
		this.#ports = this.createPorts();
	}

	static {
		softDeleteReturning = (repository, id) =>
			repository.runTerminal([id], (key) => softDeleteRowById(repository.#ports, key));
		getRepositoryBinding = <R extends object, K extends keyof R & string>(
			repository: BaseRepository<R, K>,
		): RepositoryBinding<R, K> => repository.#binding;
	}

	private createPorts(): RepositoryPorts<TEntity, PrimaryKey> {
		const binding = this.#binding;

		return createRepositoryPorts(binding, {
			mutation: (action, operation) =>
				getBindingPorts(binding).mutation(action, (repository) => operation(repository.#ports)),
			related: <R extends object, K extends keyof R & string>(repository: BaseRepository<R, K>) => {
				const related = this.relatedRepository(repository);

				return {
					findWhere: (where: QueryWhere<R>, options?: Omit<QueryOptions<R>, 'where'>) =>
						delegateOrmTerminal(
							related,
							related.findWhere,
							BaseRepository.prototype.findWhere,
							where,
							options,
						),
				};
			},
			tableOf: (repository) => repository.table,
			findAll: (options) =>
				delegateOrmTerminal(this, this.findAll, BaseRepository.prototype.findAll, options),
			findWhere: (where, options) =>
				delegateOrmTerminal(
					this,
					this.findWhere,
					BaseRepository.prototype.findWhere,
					where,
					options,
				),
			findById: (id) =>
				delegateOrmTerminal(this, this.findById, BaseRepository.prototype.findById, id),
			updateById: (id, changes) => this.updateById(id, changes),
			softDeleteById: (id) => this.softDeleteById(id),
			forceDeleteById: (id) => this.forceDeleteById(id),
			countWhere: (where, options, whereNodes) =>
				delegateOrmTerminal(
					this,
					this.countWhere,
					BaseRepository.prototype.countWhere,
					where,
					options,
					whereNodes,
				),
			averageExpression: (expression, alias, where, dialect) =>
				delegateOrmTerminal(
					this,
					this.averageExpression,
					BaseRepository.prototype.averageExpression,
					expression,
					alias,
					where,
					dialect,
				),
			chunkById: (count, callback, options) =>
				delegateOrmTerminal(
					this,
					this.chunkById,
					BaseRepository.prototype.chunkById,
					count,
					callback,
					options,
				),
			cursorPaginate: (options) =>
				delegateOrmTerminal(
					this,
					this.cursorPaginate,
					BaseRepository.prototype.cursorPaginate,
					options,
				),
			loadHasManyThroughForParents: (parents, relation, options) =>
				delegateOrmTerminal(
					this,
					this.loadHasManyThroughForParents,
					BaseRepository.prototype.loadHasManyThroughForParents,
					parents,
					relation,
					options,
				),
			loadMorphManyForParents: (parents, relation, options) =>
				delegateOrmTerminal(
					this,
					this.loadMorphManyForParents,
					BaseRepository.prototype.loadMorphManyForParents,
					parents,
					relation,
					options,
				),
		});
	}

	private relatedRepository<R extends object, K extends keyof R & string>(
		repository: BaseRepository<R, K>,
	): BaseRepository<R, K> {
		const owner = getBindingPorts(this.#binding);

		const related = getBindingPorts(getRepositoryBinding(repository));

		related.assertActive();

		if (
			owner.app !== related.app ||
			owner.pool !== related.pool ||
			owner.branch !== related.branch
		) {
			throw new TypeError('Related repositories must belong to the exact same live session.');
		}

		return owner.repository(typedRepositoryDefinition<R, K>(related.definition));
	}

	private runTerminal<A extends unknown[], V>(
		args: [...A],
		work: (...args: A) => V | Promise<V>,
	): Promise<V> {
		const run = ormTerminalRun(
			this,
			this.#binding.run,
			getBindingPorts(this.#binding).assertActive,
		);

		let plan: A;

		try {
			getBindingPorts(this.#binding).assertActive();
			plan = snapshotQueryPlan(args, new Map(), (value) => {
				if (!(value instanceof BaseRepository)) {
					return value;
				}

				const related = this.relatedRepository(value);

				return { [RELATED_REPOSITORY]: getBindingPorts(getRepositoryBinding(related)).definition };
			});
		} catch (error) {
			return run(() => {
				throw error;
			});
		}

		return run(() => {
			const args = snapshotQueryPlan(plan, new Map(), (value) => {
				const definition = Object.getOwnPropertyDescriptor(value, RELATED_REPOSITORY)?.value;

				return definition ? getBindingPorts(this.#binding).repository(definition) : value;
			});

			return work(...args);
		});
	}

	count(options: ExtendedQueryOptions<TEntity> = {}): Promise<number> {
		return this.runTerminal([options], (options) => countRows(this.#ports, options));
	}

	findAll(options: ExtendedQueryOptions<TEntity> = {}): Promise<TEntity[]> {
		return this.runTerminal([options], (options) => findAllRows(this.#ports, options));
	}

	paginate(
		options: {
			page: number;
			perPage: number;
		} & Omit<ExtendedQueryOptions<TEntity>, 'limit' | 'offset'>,
	): Promise<PaginatedResult<TEntity>> {
		return this.runTerminal([options], (options) => paginateRows(this.#ports, options));
	}

	chunk(
		count: number,
		// biome-ignore lint/suspicious/noConfusingVoidType: callbacks may return nothing (`async () => {}`) to keep going.
		callback: (rows: TEntity[]) => Promise<boolean | void>,
		options: Omit<ExtendedQueryOptions<TEntity>, 'limit' | 'offset'> = {},
	): Promise<void> {
		return this.runTerminal([count, callback, options], (count, callback, options) =>
			chunkRows(this.#ports, count, callback, options),
		);
	}

	chunkById(
		count: number,
		callback: (rows: TEntity[]) => Promise<boolean | undefined>,
		options: Omit<ExtendedQueryOptions<TEntity>, 'limit' | 'offset' | 'orderBy'> = {},
	): Promise<void> {
		return this.runTerminal([count, callback, options], (count, callback, options) =>
			chunkRowsById(this.#ports, count, callback, options),
		);
	}

	lazy(count = 1000, options: ExtendedQueryOptions<TEntity> = {}): AsyncGenerator<TEntity> {
		getBindingPorts(this.#binding).assertActive();
		const captured = snapshotQueryPlan(options);

		const batches = iterateRowChunks(this.table, count, captured, (options) =>
			this.findAll(options),
		);

		return (async function* () {
			for await (const rows of batches) {
				yield* rows;
			}
		})();
	}

	cursorPaginate(
		options: {
			perPage: number;
			cursor?: TEntity[PrimaryKey];
			cursorColumn?: PrimaryKey;
			direction?: 'asc' | 'desc';
		} & Omit<ExtendedQueryOptions<TEntity>, 'limit' | 'offset'>,
	): Promise<CursorPaginatedResult<TEntity, TEntity[PrimaryKey]>> {
		return this.runTerminal([options], (options) => cursorPaginateRows(this.#ports, options));
	}

	keysetPaginate(
		options: KeysetOptions<TEntity> &
			Omit<ExtendedQueryOptions<TEntity>, 'orderBy' | 'limit' | 'offset'>,
	): Promise<CursorPaginatedResult<TEntity, KeysetCursor>> {
		return this.runTerminal([options], (options) => keysetPaginateRows(this.#ports, options));
	}

	findById(id: TEntity[PrimaryKey]): Promise<TEntity | null> {
		return this.runTerminal([id], async (id) => {
			assertIdentifierValue(id);

			return await delegateOrmTerminal(
				this,
				this.firstOrNull,
				BaseRepository.prototype.firstOrNull,
				keyWhere<TEntity>({ [this.table.primaryKey]: id }),
			);
		});
	}

	findByIdOrThrow(
		id: TEntity[PrimaryKey],
		errorFactory?: ErrorFactory<TEntity[PrimaryKey]>,
	): Promise<TEntity> {
		return this.runTerminal([id, errorFactory], (id, errorFactory) =>
			findRowByIdOrThrow(this.#ports, id, errorFactory),
		);
	}

	findByIds(ids: readonly TEntity[PrimaryKey][]): Promise<TEntity[]> {
		return this.runTerminal([ids], (ids) => findRowsByIds(this.#ports, ids));
	}

	firstOrNull(
		where: QueryWhere<TEntity>,
		options: Omit<QueryOptions<TEntity>, 'where' | 'limit'> = {},
	): Promise<TEntity | null> {
		return this.runTerminal([where, options], (where, options) =>
			firstRowOrNull(this.#ports, where, options),
		);
	}

	upsert(
		values: MutationValues<TEntity>,
		conflictColumns: readonly (keyof TEntity & string)[],
		updateColumns?: readonly (keyof TEntity & string)[],
		options?: { readonly insertOnlyColumns?: readonly (keyof TEntity & string)[] },
	): Promise<TEntity | null> {
		return this.runTerminal(
			[values, conflictColumns, updateColumns, options],
			(values, conflictColumns, updateColumns, options) =>
				upsertRow(this.#ports, values, conflictColumns, updateColumns, options?.insertOnlyColumns),
		);
	}

	incrementById(
		id: TEntity[PrimaryKey],
		column: keyof TEntity & string,
		amount = 1,
		extra: UpdateValues<TEntity, PrimaryKey> = {},
		scope?: QueryOptions<TEntity>,
	): Promise<TEntity | null> {
		return this.runTerminal(
			[id, column, amount, extra, scope],
			async (id, column, amount, extra, scope) => {
				if (getBindingPorts(this.#binding).hooks?.transformWrite) {
					throw new TypeError(
						'SQL increments and decrements cannot apply transformWrite. Lock the row and use updateById instead.',
					);
				}

				return incrementRowById(this.#ports, id, column, amount, extra, scope);
			},
		);
	}

	decrementById(
		id: TEntity[PrimaryKey],
		column: keyof TEntity & string,
		amount = 1,
		extra: UpdateValues<TEntity, PrimaryKey> = {},
	): Promise<TEntity | null> {
		return this.runTerminal([id, column, amount, extra], async (id, column, amount, extra) => {
			return await this.incrementById(id, column, -amount, extra);
		});
	}

	create(values: MutationValues<TEntity>): Promise<TEntity> {
		return this.runTerminal([values], (values) => createRow(this.#ports, values));
	}

	/** Transform each payload, then insert atomically without observers or repository effects. */
	insertMany(values: readonly MutationValues<TEntity>[]): Promise<number> {
		return this.runTerminal([values], async (rows) => {
			if (!rows.length) {
				return 0;
			}

			const { dialect, table, session } = this.#binding;

			for (const row of rows) {
				assertDeclaredColumns(table, row, 'insertMany values');
			}

			if (getBindingPorts(this.#binding).hooks?.transformWrite) {
				const transformed: MutationValues<TEntity>[] = [];

				for (const row of rows) {
					transformed.push(await this.#ports.transformWrite('insertMany', row));
				}

				rows = transformed;
			}

			return withDatabaseErrorHandling(() =>
				session.transaction(async (tx) => {
					let inserted = 0;

					for (const statement of buildInsertManyQueries(dialect, table, rows)) {
						const [result] = await tx.execute<{ count: number }>(statement);

						inserted += insertedRowCount(result);
					}

					return inserted;
				}),
			);
		});
	}

	/** Set-based writes intentionally bypass per-row model observers and write casts. */
	updateWhere(
		changes: UpdateValues<TEntity, PrimaryKey>,
		options: QueryOptions<TEntity>,
	): Promise<number> {
		return this.runTerminal([changes, options], async (changes, options) => {
			return executeConditionalWrite(this.#ports, 'update', changes, options);
		});
	}

	deleteWhere(options: QueryOptions<TEntity>): Promise<number> {
		return this.runTerminal([options], async (options) => {
			return executeConditionalWrite(this.#ports, 'delete', {}, options);
		});
	}

	updateWhereReturning<K extends keyof TEntity & string>(
		changes: UpdateValues<TEntity, PrimaryKey>,
		columns: readonly K[],
		options: QueryOptions<TEntity>,
	): Promise<Pick<TEntity, K>[]> {
		return this.runTerminal([changes, columns, options], (changes, columns, options) =>
			updateRowsWhereReturning(this.#ports, changes, columns, options),
		);
	}

	updateById(
		id: TEntity[PrimaryKey],
		changes: UpdateValues<TEntity, PrimaryKey>,
	): Promise<TEntity | null> {
		return this.runTerminal([id, changes], (id, changes) =>
			updateRowById(this.#ports, id, changes),
		);
	}

	updateByIdOrThrow(
		id: TEntity[PrimaryKey],
		changes: UpdateValues<TEntity, PrimaryKey>,
		errorFactory?: ErrorFactory<TEntity[PrimaryKey]>,
	): Promise<TEntity> {
		return this.runTerminal([id, changes, errorFactory], (id, changes, errorFactory) =>
			updateRowByIdOrThrow(this.#ports, id, changes, errorFactory),
		);
	}

	deleteById(id: TEntity[PrimaryKey]): Promise<boolean> {
		return this.runTerminal([id], (id) => deleteRowById(this.#ports, id));
	}

	softDeleteById(id: TEntity[PrimaryKey]): Promise<boolean> {
		return softDeleteReturning(this, id).then((row) => row !== null);
	}

	forceDeleteById(id: TEntity[PrimaryKey]): Promise<boolean> {
		return this.runTerminal([id], (id) => forceDeleteRowById(this.#ports, id));
	}

	restoreById(id: TEntity[PrimaryKey]): Promise<TEntity | null> {
		return this.runTerminal([id], (id) => restoreRowById(this.#ports, id));
	}

	getTable(): TableDefinition<TEntity, PrimaryKey> {
		return this.table;
	}

	query(where: QueryWhere<TEntity> = {}): RepositoryQuery<TEntity, PrimaryKey> {
		return new RepositoryQuery(this, where);
	}

	protected findWhere(
		where: QueryWhere<TEntity>,
		options: Omit<QueryOptions<TEntity>, 'where'> = {},
	): Promise<TEntity[]> {
		return this.runTerminal([where, options], async (where, options) => {
			return await delegateOrmTerminal(this, this.findAll, BaseRepository.prototype.findAll, {
				...options,
				where,
			});
		});
	}

	protected countWhere(
		where: QueryWhere<TEntity> = {},
		options: Pick<
			QueryOptions<TEntity>,
			'withTrashed' | 'onlyTrashed' | 'joins' | 'groupBy' | 'having'
		> = {},
		whereNodes: readonly WhereNode<TEntity>[] = [],
	): Promise<number> {
		return this.runTerminal([where, options, whereNodes], (where, options, whereNodes) =>
			countRowsWhere(this.#ports, where, options, whereNodes),
		);
	}

	protected averageColumn(
		column: keyof TEntity & string,
		where: QueryWhere<TEntity> = {},
	): Promise<NumericAggregateValue> {
		return this.runTerminal([column, where], (column, where) =>
			aggregateColumn(this.#ports, 'AVG', column, where),
		);
	}

	protected averageExpression(
		expression: string,
		alias: string,
		where: QueryWhere<TEntity> = {},
		dialect: SqlDialect = this.#binding.dialect,
	): Promise<ScalarAggregateValue> {
		return this.runTerminal(
			[expression, alias, where, dialect],
			(expression, alias, where, dialect) =>
				projectAverage(this.#ports, expression, alias, where, dialect),
		);
	}

	/** One plain grouped projection; SQL numeric totals remain exact text, never implicit JS numbers. */
	sumBy<K extends keyof TEntity & string>(
		groupColumn: K,
		column: keyof TEntity & string,
		options: ExtendedQueryOptions<TEntity> = {},
	): Promise<Array<{ value: TEntity[K] | null; sum: string | null }>> {
		return this.runTerminal([groupColumn, column, options], (groupColumn, column, options) =>
			sumRowsBy(this.#ports, groupColumn, column, options),
		);
	}

	sum(
		column: keyof TEntity & string,
		where: QueryWhere<TEntity> = {},
	): Promise<NumericAggregateValue> {
		return this.runTerminal([column, where], (column, where) =>
			aggregateColumn(this.#ports, 'SUM', column, where),
		);
	}

	avg(
		column: keyof TEntity & string,
		where: QueryWhere<TEntity> = {},
	): Promise<NumericAggregateValue> {
		return this.runTerminal([column, where], (column, where) =>
			aggregateColumn(this.#ports, 'AVG', column, where),
		);
	}

	min(
		column: keyof TEntity & string,
		where: QueryWhere<TEntity> = {},
	): Promise<ScalarAggregateValue> {
		return this.runTerminal([column, where], (column, where) =>
			aggregateColumn(this.#ports, 'MIN', column, where),
		);
	}

	max(
		column: keyof TEntity & string,
		where: QueryWhere<TEntity> = {},
	): Promise<ScalarAggregateValue> {
		return this.runTerminal([column, where], (column, where) =>
			aggregateColumn(this.#ports, 'MAX', column, where),
		);
	}

	protected pluckNumberValues(
		expression: string,
		alias: string,
		options: QueryOptions<TEntity> = {},
	): Promise<NumericAggregateValue[]> {
		return this.runTerminal([expression, alias, options], (expression, alias, options) =>
			pluckNumbers(this.#ports, expression, alias, options),
		);
	}

	protected countGroupedBy<K extends keyof TEntity & string>(
		column: K,
		where: QueryWhere<TEntity> = {},
	): Promise<Array<{ value: TEntity[K] | null; count: number }>> {
		return this.runTerminal([column, where], (column, where) =>
			countRowsGroupedBy(this.#ports, column, where),
		);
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
		return this.runTerminal([relation, parentId, options], async (relation, parentId, options) => {
			return await delegateOrmTerminal(
				this,
				this.findWhere,
				BaseRepository.prototype.findWhere,
				keyWhere<TEntity>({ [relation.foreignKey]: parentId }),
				options,
			);
		});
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
		return this.runTerminal([parents, relation, options], (parents, relation, options) =>
			loadHasMany(this.#ports, parents, relation, options),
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
		return this.runTerminal([parentId, relation, options], (parentId, relation, options) =>
			findHasManyThrough(this.#ports, parentId, relation, options),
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
		return this.runTerminal([parents, relation, options], (parents, relation, options) =>
			loadHasManyThrough(this.#ports, parents, relation, options),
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
		parentRepository: BaseRepository<TParent, OwnerKey>,
		options: Omit<QueryOptions<TParent>, 'where'> = {},
	): Promise<Map<TChild[ForeignKey], TParent>> {
		return this.runTerminal(
			[children, relation, parentRepository, options],
			(children, relation, parentRepository, options) =>
				loadBelongsTo(this.#ports, children, relation, parentRepository, options),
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
		return this.runTerminal([parents, relation, options], (parents, relation, options) =>
			loadMorphMany(this.#ports, parents, relation, options),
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
		return this.runTerminal([parents, relation, options], (parents, relation, options) =>
			loadMorphOne(this.#ports, parents, relation, options),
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
		repositoriesByType: ReadonlyMap<string, BaseRepository<TParent, OwnerKey>>,
		options: Omit<QueryOptions<TParent>, 'where'> = {},
	): Promise<Map<TChild[MorphIdKey], TParent>> {
		return this.runTerminal(
			[children, relation, repositoriesByType, options],
			(children, relation, repositoriesByType, options) =>
				loadMorphTo(this.#ports, children, relation, repositoriesByType, options),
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
		relatedRepository: BaseRepository<TRelated, RelatedKey>,
		options: Omit<QueryOptions<TRelated>, 'where'> = {},
	): Promise<Map<TParent[ParentKey], TRelated[]>> {
		return this.runTerminal(
			[parents, relation, relatedRepository, options],
			(parents, relation, relatedRepository, options) =>
				loadBelongsToMany(this.#ports, parents, relation, relatedRepository, options),
		);
	}
}

export type { NumericAggregateValue, ScalarAggregateValue } from './types';
export { BaseRepository, getRepositoryBinding, softDeleteReturning };
export default BaseRepository;
