import { getBindingPorts } from '#strata-orm-internal';

import type BaseRepository from './baseRepository.ts';
import type { RepositoryAction, RepositoryBinding } from './definitions.ts';
import { snapshotQueryPlan } from './queryPlanSnapshot';
import type { SqlDialect } from './sqlDialects';
import type { TableDefinition } from './table.ts';
import type { QueryOptions, QueryWhere } from './types.ts';
import type { WhereNode } from './whereBuilder.ts';

export type ExtendedQueryOptions<TEntity extends object> = QueryOptions<TEntity> & {
	whereNodes?: WhereNode<TEntity>[];
};

export type ErrorFactory<TValue> = (value: TValue) => Error;

/**
 * Equality (scalar), IN (array) or cursor comparison filter over key columns whose values
 * come from ids, cursors or loaded rows (`TEntity[K]`, `TParent[LocalKey]`, pivot keys).
 * QueryFilterValue cannot be related to arbitrary entity column types, but the where
 * compiler binds such scalars and arrays as parameters unchanged, so this only re-labels
 * the plan. It is the one place key-sourced filters enter the typed QueryWhere contract.
 */
export function keyWhere<TTarget>(filter: Readonly<Record<string, unknown>>): QueryWhere<TTarget> {
	return filter as QueryWhere<TTarget>;
}

/**
 * A shallow plain copy of a row, typed open to string-keyed reads and writes for the
 * metadata columns and eager aliases a query adds beside the entity's own columns.
 */
export function openRow<TRow extends object>(row: TRow): TRow & Record<string, unknown> {
	const open: Record<string, unknown> = {};

	return { ...open, ...row };
}

// Enumerable symbol metadata survives ordinary subclass option spreading while
// keeping this execution detail out of the public QueryOptions contract.
export const RELATION_WINDOW = Symbol('relationWindow');

export type RelationWindowOptions<TEntity extends object> = ExtendedQueryOptions<TEntity> & {
	[RELATION_WINDOW]?: { table: string; column: string; ownerAlias?: string };
};

type Repository<TEntity extends object, PrimaryKey extends keyof TEntity & string> = BaseRepository<
	TEntity,
	PrimaryKey
>;

/**
 * The privileged operations a repository hands to its responsibility modules
 * (reads, writes, aggregates, relation loaders). BaseRepository builds one per
 * instance; every repository method listed here dispatches through that instance,
 * so subclass overrides (including protected findWhere/findAll) stay in the path.
 */
export interface RepositoryPorts<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
> {
	readonly table: TableDefinition<TEntity, PrimaryKey>;
	readonly dialect: SqlDialect;
	/** Whether the bound session is an explicit transaction (row locks need one). */
	inTransaction(): boolean;
	unsafe<R>(text: string, params?: readonly unknown[]): Promise<R[]>;
	transformQuery(options: ExtendedQueryOptions<TEntity>): ExtendedQueryOptions<TEntity>;
	transformWrite(action: RepositoryAction, values: Partial<TEntity>): Promise<Partial<TEntity>>;
	hydrateRow(row: TEntity): TEntity;
	publish(action: RepositoryAction, row: Readonly<TEntity>): Promise<void>;
	publishForceDeleted(id: TEntity[PrimaryKey]): Promise<void>;
	assertMutation(action: RepositoryAction): void;
	/** Model-observed mutation; the operation receives the ports of the mutating repository. */
	mutation<T>(
		action: RepositoryAction,
		operation: (ports: RepositoryPorts<TEntity, PrimaryKey>) => Promise<T>,
	): Promise<T>;
	/** MySQL write transaction; the operation receives the ports of the reselected repository. */
	mysqlMutation<T>(
		operation: (ports: RepositoryPorts<TEntity, PrimaryKey>) => Promise<T>,
	): Promise<T>;
	/** A related repository on the exact same live session (protected findWhere included). */
	related<R extends object, K extends keyof R & string>(
		repository: BaseRepository<R, K>,
	): { findWhere: Repository<R, K>['findWhere'] };
	tableOf<R extends object, K extends keyof R & string>(
		repository: BaseRepository<R, K>,
	): TableDefinition<R, K>;
	findAll: Repository<TEntity, PrimaryKey>['findAll'];
	findWhere: Repository<TEntity, PrimaryKey>['findWhere'];
	findById: Repository<TEntity, PrimaryKey>['findById'];
	updateById: Repository<TEntity, PrimaryKey>['updateById'];
	softDeleteById: Repository<TEntity, PrimaryKey>['softDeleteById'];
	forceDeleteById: Repository<TEntity, PrimaryKey>['forceDeleteById'];
	firstOrNull: Repository<TEntity, PrimaryKey>['firstOrNull'];
	countWhere: Repository<TEntity, PrimaryKey>['countWhere'];
	averageExpression: Repository<TEntity, PrimaryKey>['averageExpression'];
	chunkById: Repository<TEntity, PrimaryKey>['chunkById'];
	cursorPaginate: Repository<TEntity, PrimaryKey>['cursorPaginate'];
	loadHasManyThroughForParents: Repository<TEntity, PrimaryKey>['loadHasManyThroughForParents'];
	loadMorphManyForParents: Repository<TEntity, PrimaryKey>['loadMorphManyForParents'];
}

/** The repository's own ports beyond what its binding alone provides. */
export type InstancePorts<TEntity extends object, PrimaryKey extends keyof TEntity & string> = Omit<
	RepositoryPorts<TEntity, PrimaryKey>,
	BindingPortName
>;

type BindingPortName =
	| 'table'
	| 'dialect'
	| 'inTransaction'
	| 'unsafe'
	| 'transformQuery'
	| 'transformWrite'
	| 'hydrateRow'
	| 'publish'
	| 'publishForceDeleted'
	| 'assertMutation';

/** Completes a repository's ports with the operations derived from its binding alone. */
export function createRepositoryPorts<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	binding: RepositoryBinding<TEntity, PrimaryKey>,
	instance: InstancePorts<TEntity, PrimaryKey>,
): RepositoryPorts<TEntity, PrimaryKey> {
	return {
		...instance,
		table: binding.table,
		get dialect() {
			return binding.dialect;
		},
		inTransaction: () => 'requestRollback' in binding.session,
		unsafe: <R>(text: string, params: readonly unknown[] = []): Promise<R[]> =>
			binding.session.execute<R>({ text, params }).then((rows) => [...rows]),
		transformQuery: (options) => {
			const hook = getBindingPorts(binding).hooks?.transformQuery;

			return snapshotQueryPlan(hook ? hook(options, binding) : options);
		},
		transformWrite: (action, values) => {
			const hook = getBindingPorts(binding).hooks?.transformWrite;

			return Promise.resolve(hook ? hook(action, snapshotQueryPlan(values), binding) : values).then(
				(output) => snapshotQueryPlan(output),
			);
		},
		hydrateRow: (row) => {
			const hook = getBindingPorts(binding).hooks?.hydrateRow;

			return hook ? snapshotQueryPlan(hook(snapshotQueryPlan(row), binding)) : row;
		},
		publish: (action, row) => getBindingPorts(binding).publish(action, row),
		/**
		 * Force-deleted listeners receive an `{ id }` stub, not a row: the record is gone and is
		 * not re-read. The listener contract still types every publication as `Readonly<TEntity>`,
		 * so this is the single place the stub is presented under that type.
		 */
		publishForceDeleted: (id) => {
			const stub: Readonly<{ id: TEntity[PrimaryKey] }> = { id };

			return getBindingPorts(binding).publish('force-deleted', stub as unknown as TEntity);
		},
		assertMutation: (action) => getBindingPorts(binding).assertMutation(action),
	};
}
