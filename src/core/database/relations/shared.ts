import type { TableBinding } from '../definitions';
/** Helpers and types shared by every relation query. */
import { Model } from '../model.ts';
import { acceptRelationRecord, followModel } from '../modelAccess.ts';
import { getBindingPorts, type Session } from '../ormInternal';
import { buildJoinClause, buildQueryWhereClause, quoteIdentifier } from '../query.ts';
import { buildReturningColumns } from '../queryClauses';
import { implicitLoadBlocked } from '../queryDiagnostics';
import { snapshotQueryPlan } from '../queryPlanSnapshot.ts';
import { assertDefinedWhere } from '../queryWhere.ts';
import type { SqlDialect } from '../sqlDialects';
import { assertRelatedTable } from '../tablePorts.ts';
import type { TableQuery } from '../tableQuery.ts';
import type { QueryOptions, QueryWhere } from '../types.ts';

export function relationFilter<R extends object>(where: QueryWhere<R>): QueryWhere<R> {
	if (
		where === null ||
		typeof where !== 'object' ||
		(Object.getPrototypeOf(where) !== Object.prototype && Object.getPrototypeOf(where) !== null)
	) {
		throw new TypeError('Relation where() requires a plain predicate object.');
	}

	const filter = snapshotQueryPlan(where);

	assertDefinedWhere(filter);

	return filter;
}

async function executeRows<R extends object = Record<string, unknown>>(
	session: Session,
	sql: string,
	parameters: readonly unknown[] = [],
): Promise<R[]> {
	return [...(await session.execute<R>({ text: sql, params: parameters }))];
}

function snapshotHost<R extends object, K extends keyof R & string>(
	host: RelationHost<R, K>,
): RelationSnapshot<R, K> {
	const binding = relationBinding(host);

	getBindingPorts(binding).assertActive();
	const values = Object.fromEntries(binding.table.columns.map((key) => [key, host.get(key)])) as R;

	const detached = snapshotQueryPlan(values);

	const id = snapshotQueryPlan(host.id);

	const acceptRelatedWrite =
		host instanceof Model
			? (record: R, foreignKey: keyof R & string) =>
					acceptRelationRecord<R, K>(host, record, foreignKey)
			: host.acceptRelatedWrite;

	return {
		id,
		get: <P extends keyof R>(key: P) => detached[key],
		binding,
		...(acceptRelatedWrite ? { acceptRelatedWrite } : {}),
	};
}

type RelatedRecord = {
	id: unknown;
	get(key: string): unknown;
};

interface RelatedModelClass<TRelated extends object, RelatedKey extends keyof TRelated & string> {
	name: string;
	readonly binding: TableBinding<TRelated, RelatedKey>;
	create(
		attributes: Record<string, unknown>,
		forced?: Record<string, unknown>,
	): Promise<RelatedRecord>;
	newFromRecord(record: TRelated, exists?: boolean): RelatedRecord;
	/**
	 * Hydrates a row the ORM itself loaded (an eager-load result), whose shape the loading
	 * query owns. Same hydration as `newFromRecord`, without claiming the row is a `TRelated`.
	 */
	newFromTrustedRecord(record: object, exists?: boolean): RelatedRecord;
	/** The related model's registered query scopes, when it has any. */
	scopeQuery(): TableQuery<TRelated, RelatedKey>;
	/** This model on `session`: a transaction writes through its own model, not the relation's. */
	on(session: Session): RelatedModelClass<TRelated, RelatedKey>;
	/** A copy of `record`, loaded on another session of this database, bound to this one. */
	bind(record: RelatedRecord): RelatedRecord;
}

interface RelationSnapshot<TEntity extends object, PrimaryKey extends keyof TEntity & string> {
	readonly id: TEntity[PrimaryKey];
	readonly binding: TableBinding<TEntity, PrimaryKey>;
	get<K extends keyof TEntity & string>(key: K): TEntity[K];
	acceptRelatedWrite?(record: TEntity, foreignKey: keyof TEntity & string): void;
}

type RelationHost<R extends object, K extends keyof R & string> =
	Model<R, K> | RelationSnapshot<R, K>;

function relationBinding<R extends object, K extends keyof R & string>(
	host: RelationHost<R, K>,
): TableBinding<R, K> {
	return host instanceof Model ? followModel<R, K>(host) : host.binding;
}

type RelationKind =
	| 'hasMany'
	| 'hasOne'
	| 'belongsTo'
	| 'belongsToMany'
	| 'hasManyThrough'
	| 'morphMany'
	| 'morphOne'
	| 'morphTo';

type ExistsClause = {
	sql: string;
	params: unknown[];
	target?: { readonly name: string; readonly columns: readonly string[] };
};

/**
 * Claims a one-column filter built from a runtime key (a relation key column) and a key value
 * read from a loaded row as a `QueryWhere<T>`. Row key values are database scalars, but their
 * attribute types cannot prove it; the query compiler binds them as parameters.
 */
function asWhere<T extends object>(where: Record<string, unknown>): QueryWhere<T> {
	return where as QueryWhere<T>;
}

function requireRelationKey<T>(value: T): NonNullable<T> {
	if (value === undefined || value === null) {
		throw new TypeError('Relation writes require a non-null parent or owner key.');
	}

	return value;
}

function ownerId(owner: { id?: unknown } | RelatedRecord, ownerKey: string): unknown {
	if (owner && typeof owner === 'object' && 'get' in owner && typeof owner.get === 'function') {
		return requireRelationKey(owner.get(ownerKey));
	}

	if (owner && typeof owner === 'object' && 'id' in owner && owner.id !== undefined) {
		return requireRelationKey(owner.id);
	}

	throw new TypeError('belongsTo.associate() requires a related model or { id }.');
}

function thenGet<T>(
	get: () => Promise<T>,
	onfulfilled?: ((value: T) => unknown) | null,
	onrejected?: ((reason: unknown) => unknown) | null,
): Promise<unknown> {
	const result = implicitLoadBlocked()
		? Promise.reject<T>(
				new Error('Implicit relation loading disabled. Use with() or an explicit get().'),
			)
		: get();

	return result.then(onfulfilled ?? undefined, onrejected ?? undefined);
}

/**
 * Claims a column name that is only known at runtime as a key of `T`: a foreign-key or morph
 * column derived by naming convention, or a column passed as a plain string to a relation's
 * `pluck()` / `value()`. The attribute type cannot prove such a column exists; the database
 * rejects an unknown column when the query runs. Every such claim in the relation layer goes
 * through here, so explicit, caller-typed keys never do.
 */
function runtimeColumn<T extends object>(column: string): keyof T & string {
	return column as keyof T & string;
}

function pluckFromQuery<T extends object, K extends keyof T & string>(
	query: TableQuery<T, K> | null | undefined,
	column: string,
	keyBy?: string,
): Promise<unknown[] | Map<unknown, unknown>> {
	if (!query) {
		return Promise.resolve(keyBy === undefined ? [] : new Map());
	}

	return keyBy === undefined
		? query.pluck(runtimeColumn<T>(column))
		: query.pluck(runtimeColumn<T>(column), runtimeColumn<T>(keyBy));
}

function relatedOptions<T extends object, K extends keyof T & string>(
	model: RelatedModelClass<T, K>,
	filters: QueryWhere<T>[],
	options: Omit<QueryOptions<T>, 'where'> = {},
): QueryOptions<T> {
	const query = model.scopeQuery();

	for (const filter of filters) {
		query.withOptions({ where: filter });
	}

	return { ...query.getOptions(), ...options };
}

function relatedRead<
	T extends object,
	K extends keyof T & string,
	R extends object,
	B extends keyof R & string,
>(
	model: RelatedModelClass<T, K>,
	owner: TableBinding<R, B>,
	binding: QueryWhere<T>,
	filters: QueryWhere<T>[],
	options: Omit<QueryOptions<T>, 'where'> = {},
): TableQuery<T, K> {
	assertRelatedTable(owner, model.binding);
	const query = model.scopeQuery();

	query.withOptions({ where: binding }).protectWhere();
	for (const filter of filters) {
		query.withOptions({ where: filter });
	}

	if (options.orderBy) {
		query.orderBy(options.orderBy);
	}

	if (options.limit !== undefined) {
		query.limit(options.limit);
	}

	return query;
}

function relatedConditions<T extends object, K extends keyof T & string>(
	dialect: SqlDialect,
	model: RelatedModelClass<T, K>,
	filters: QueryWhere<T>[],
	options: Omit<QueryOptions<T>, 'where'> = {},
	parameters: unknown[] = [],
	reservedTables: string[] = [],
) {
	const compiled = relatedOptions(model, filters, options);

	if (reservedTables.length > 1 && reservedTables[0] === reservedTables[1]) {
		throw new TypeError('The pivot or through table cannot shadow the outer relation table.');
	}

	if (compiled.joins?.some((join) => reservedTables.includes(join.table))) {
		throw new Error(
			'A related model scope joins a reserved relation table; use an explicitly aliased correlated predicate instead.',
		);
	}

	const extra = buildQueryWhereClause(
		dialect,
		model.binding.table,
		compiled,
		compiled.whereNodes,
		parameters,
	);

	const table = model.binding.table;

	const source = quoteIdentifier(dialect, table.name);

	const joins = buildJoinClause(dialect, compiled.joins);

	if (reservedTables.includes(table.name)) {
		// Qualify the correlation against an aliased derived table. Keeping joins and
		// filters inside preserves scope SQL, including explicitly qualified references.
		// A relation can reserve the outer table plus at most one pivot or bridge.
		const name =
			['strata_related', 'strata_related_'].find(
				(candidate) => !reservedTables.includes(candidate),
			) ?? 'strata_related__';

		return {
			source: `(SELECT ${buildReturningColumns(dialect, table)} FROM ${source}${joins}${extra.clause}) AS ${quoteIdentifier(dialect, name)}`,
			target: { name, columns: table.columns },
			sql: '',
			joins: '',
			params: extra.params,
		};
	}

	const predicate = extra.clause.replace(/^ WHERE /, '');

	return {
		sql: predicate ? ` AND (${predicate})` : '',
		joins,
		source,
		target: table,
		params: extra.params,
	};
}

type AnyRelationQuery = {
	kind: RelationKind;
	snapshot(): AnyRelationQuery;
	applyEagerLoad(query: unknown, alias: string): void;
	hydrateEager(row: Record<string, unknown>, alias: string): unknown;
	get(): Promise<unknown>;
	toExistsClause(parentTable: string): ExistsClause;
	where(where: Record<string, unknown>): unknown;
	then?: (
		onfulfilled?: ((value: unknown) => unknown) | null,
		onrejected?: ((reason: unknown) => unknown) | null,
	) => Promise<unknown>;
};

export type {
	AnyRelationQuery,
	ExistsClause,
	RelatedModelClass,
	RelatedRecord,
	RelationHost,
	RelationKind,
};
export {
	asWhere,
	executeRows,
	ownerId,
	pluckFromQuery,
	relatedConditions,
	relatedOptions,
	relatedRead,
	relationBinding,
	requireRelationKey,
	runtimeColumn,
	snapshotHost,
	thenGet,
};
