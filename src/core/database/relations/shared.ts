import { getBindingPorts } from '#strata-orm-internal';
import type { Session } from '#strata-orm-internal';

/** Helpers and types shared by every relation query. */
import type BaseRepository from '../baseRepository.ts';
import { getRepositoryBinding } from '../baseRepository.ts';
import { Model } from '../model.ts';
import { acceptRelationRecord } from '../modelAccess.ts';
import { buildJoinClause, buildQueryWhereClause } from '../query.ts';
import { snapshotQueryPlan } from '../queryPlanSnapshot.ts';
import { assertDefinedWhere } from '../queryWhere.ts';
import type { RepositoryQuery } from '../repositoryQuery.ts';
import type { SqlDialect } from '../sqlDialects';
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

function reselectRelated<R extends object, K extends keyof R & string>(
	repository: BaseRepository<R, K>,
	session: Session,
): BaseRepository<R, K> {
	const binding = getRepositoryBinding(repository);

	getBindingPorts(binding).assertActive();

	if (binding.session !== session) {
		throw new TypeError('Related repository requires the exact active session.');
	}

	return repository;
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
): RelationHost<R, K> {
	const repository = host.getRepository();

	const binding = getRepositoryBinding(repository);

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
		getRepository: () => repository,
		...(acceptRelatedWrite ? { acceptRelatedWrite } : {}),
	};
}

type RelatedRecord = {
	id: unknown;
	get(key: string): unknown;
};

interface RelatedModelClass<TRelated extends object, RelatedKey extends keyof TRelated & string> {
	name: string;
	repository(): BaseRepository<TRelated, RelatedKey>;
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
	scopeQuery?(query: RepositoryQuery<TRelated, RelatedKey>): RepositoryQuery<TRelated, RelatedKey>;
}

interface RelationHost<TEntity extends object, PrimaryKey extends keyof TEntity & string> {
	readonly id: TEntity[PrimaryKey];
	get<K extends keyof TEntity & string>(key: K): TEntity[K];
	getRepository(): BaseRepository<TEntity, PrimaryKey>;
	acceptRelatedWrite?(record: TEntity, foreignKey: keyof TEntity & string): void;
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

type ExistsClause = { sql: string; params: unknown[] };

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
	return get().then(onfulfilled ?? undefined, onrejected ?? undefined);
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
	query: RepositoryQuery<T, K> | null | undefined,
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

function scopedRelatedQuery<T extends object, K extends keyof T & string>(
	model: RelatedModelClass<T, K>,
	repository = model.repository(),
): RepositoryQuery<T, K> {
	const query = repository.query();

	return model.scopeQuery?.(query) ?? query;
}

function relatedOptions<T extends object, K extends keyof T & string>(
	model: RelatedModelClass<T, K>,
	filters: QueryWhere<T>[],
	options: Omit<QueryOptions<T>, 'where'> = {},
): QueryOptions<T> {
	const query = scopedRelatedQuery(model);

	for (const filter of filters) {
		query.where(filter);
	}

	return { ...query.getOptions(), ...options };
}

function relatedRead<T extends object, K extends keyof T & string>(
	model: RelatedModelClass<T, K>,
	connection: Session,
	binding: QueryWhere<T>,
	filters: QueryWhere<T>[],
	options: Omit<QueryOptions<T>, 'where'> = {},
): RepositoryQuery<T, K> {
	const query = scopedRelatedQuery(model, reselectRelated(model.repository(), connection));

	query.where(binding).protectWhere();
	for (const filter of filters) {
		query.where(filter);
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

	if (compiled.joins?.some((join) => reservedTables.includes(join.table))) {
		throw new Error(
			'A related model scope joins a reserved relation table; use an explicitly aliased correlated predicate instead.',
		);
	}

	const extra = buildQueryWhereClause(
		dialect,
		model.repository().getTable(),
		compiled,
		compiled.whereNodes,
		parameters,
	);

	const predicate = extra.clause.replace(/^ WHERE /, '');

	return {
		sql: predicate ? ` AND (${predicate})` : '',
		joins: buildJoinClause(dialect, compiled.joins),
		params: extra.params,
	};
}

type AnyRelationQuery = {
	kind: RelationKind;
	snapshot(): AnyRelationQuery;
	applyEagerLoad(query: unknown, alias: string): void;
	hydrateEager(row: Record<string, unknown>, alias: string, forNestedLoading?: boolean): unknown;
	get(): Promise<unknown>;
	toExistsClause(parentTable: string): ExistsClause;
	where?(where: Record<string, unknown>): unknown;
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
	reselectRelated,
	requireRelationKey,
	runtimeColumn,
	scopedRelatedQuery,
	snapshotHost,
	thenGet,
};
