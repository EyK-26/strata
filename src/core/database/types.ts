import type { FullTextColumn, FullTextOptions, TextSearchQuery } from './fullText.ts';
import type { QueryExpression } from './queryExpression.ts';
import type { WhereNode } from './whereBuilder.ts';

/** Exact decimal/large-integer text or an already representable native number. */
type NumericAggregateValue = number | string;

type ScalarAggregateValue = NumericAggregateValue | Date;

type DatabaseComparable = string | number | bigint | Date;

type DatabaseScalar = DatabaseComparable | boolean | null;

type QueryJsonValue =
	| null
	| boolean
	| number
	| string
	| readonly QueryJsonValue[]
	| { readonly [key: string]: QueryJsonValue };

type QueryOperator = {
	eq?: DatabaseScalar;
	ne?: DatabaseScalar;
	in?: readonly DatabaseScalar[];
	notIn?: readonly DatabaseScalar[];
	gt?: DatabaseComparable;
	gte?: DatabaseComparable;
	lt?: DatabaseComparable;
	lte?: DatabaseComparable;
	isNull?: boolean;
	ilike?: string;
	tsMatch?: TextSearchQuery;
	json?: QueryJsonValue;
	array?: readonly DatabaseScalar[];
};

type QueryFilterValue = DatabaseScalar | QueryExpression;

type QueryWhere<TEntity> = Partial<Record<keyof TEntity & string, QueryFilterValue>> &
	Partial<Record<string, QueryFilterValue>>;

/** What may be written or compared: a `Date` column takes a date string as well. */
type ModelInput<T> = T | (Extract<T, Date> extends never ? never : string);

/** Ordinary model filters constrain keys and operators to their declared scalar values. */
type ModelFilterScalar<T> = unknown extends T
	? DatabaseScalar
	: Extract<ModelInput<T>, DatabaseScalar>;

type ModelFilterOperator<T> = unknown extends T
	? QueryOperator
	: {
			eq?: ModelFilterScalar<T>;
			ne?: ModelFilterScalar<T>;
			in?: readonly ModelFilterScalar<T>[];
			notIn?: readonly ModelFilterScalar<T>[];
			gt?: Extract<ModelFilterScalar<T>, DatabaseComparable>;
			gte?: Extract<ModelFilterScalar<T>, DatabaseComparable>;
			lt?: Extract<ModelFilterScalar<T>, DatabaseComparable>;
			lte?: Extract<ModelFilterScalar<T>, DatabaseComparable>;
			isNull?: boolean;
			json?: Extract<T, QueryJsonValue>;
			array?: Extract<T, readonly DatabaseScalar[]>;
		} & (Extract<T, string> extends never
			? { ilike?: never; tsMatch?: never }
			: { ilike?: string; tsMatch?: TextSearchQuery });

type ModelWhere<TEntity> = string extends keyof TEntity
	? QueryWhere<TEntity>
	: {
			[K in keyof TEntity & string]?:
				ModelFilterScalar<TEntity[K]> | QueryExpression<ModelFilterOperator<TEntity[K]>>;
		};

/** Omission stays legal: DB defaults, generated columns and fillable/timestamp policy are runtime concerns. */
type ModelWriteValues<TEntity> = { [K in keyof TEntity]?: ModelInput<TEntity[K]> };

/** Direct scalar equality values that can also be assigned to a missing model. */
type MatchAttributes<TEntity> = {
	[K in keyof TEntity & string]?: ModelFilterScalar<TEntity[K]>;
};

/** Never let a creation helper silently match the first row of an unfiltered query. */
type ModelMatch<TEntity> = MatchAttributes<TEntity> &
	{
		[K in keyof TEntity & string]: Required<Pick<MatchAttributes<TEntity>, K>>;
	}[keyof TEntity & string];

type QueryOrder<TEntity> = {
	column: keyof TEntity & string;
	direction?: 'ASC' | 'DESC' | 'asc' | 'desc';
	/** Explicit placement; omitted retains the database's default. */
	nulls?: 'first' | 'last';
};

type QueryOrderShorthand<TEntity> = Partial<
	Record<keyof TEntity & string, 'ASC' | 'DESC' | 'asc' | 'desc'>
>;

type QueryJoinOn = {
	left: { table: string; column: string };
	right: { table: string; column: string };
};

type QueryJoin = {
	type: 'inner' | 'left';
	table: string;
	on: QueryJoinOn[];
};

type QuerySelectItem =
	| { kind: 'textColumn'; table: string; column: string; as: string }
	| { kind: 'columnType'; table: string; column: string; as: string }
	| { kind: 'column'; table: string; column: string; as?: string }
	| { kind: 'literalText'; value: string; as: string }
	| {
			kind: 'subqueryCount';
			result?: 'numeric' | 'boolean';
			sql: string;
			params: readonly unknown[];
			as: string;
	  }
	| { kind: 'tsRank'; table: string; column: string; query: string; as: string; config?: string };

type QueryLockOptions = {
	wait?: 'wait' | 'nowait' | 'skipLocked';
	/** PostgreSQL table names in this query; aliases are not inferred. */
	of?: readonly string[];
};

type QueryLock = QueryLockOptions & { mode: 'update' | 'share' };

interface QueryOptions<TEntity extends object> {
	lock?: QueryLock;
	whereNodes?: WhereNode<TEntity>[];
	where?: QueryWhere<TEntity>;
	orderBy?: QueryOrder<TEntity> | QueryOrder<TEntity>[] | QueryOrderShorthand<TEntity>;
	limit?: number;
	offset?: number;
	withTrashed?: boolean;
	onlyTrashed?: boolean;
	joins?: QueryJoin[];
	groupBy?: string | string[];
	having?: QueryWhere<TEntity>;
	select?: QuerySelectItem[];
}

type MutationValues<TEntity> = Partial<TEntity>;

type UpdateValues<
	TEntity,
	PrimaryKey extends keyof TEntity & string = keyof TEntity & string,
> = Partial<Omit<TEntity, PrimaryKey>>;

export type {
	DatabaseScalar,
	FullTextColumn,
	FullTextOptions,
	TextSearchQuery,
	ModelMatch,
	ModelWhere,
	ModelInput,
	ModelWriteValues,
	MutationValues,
	NumericAggregateValue,
	ScalarAggregateValue,
	QueryFilterValue,
	QueryJsonValue,
	QueryJoin,
	QueryLockOptions,
	QueryOperator,
	QueryOptions,
	QueryOrder,
	QuerySelectItem,
	QueryWhere,
	UpdateValues,
};
