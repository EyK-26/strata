import { qualifyColumn, quoteIdentifier } from '../querySql.ts';
import type { HasManyThroughRelation } from '../relationships.ts';
import { TableQuery } from '../tableQuery.ts';

import { Relation, type RelationModelQuery } from './relation.ts';
import {
	asWhere,
	type ExistsClause,
	relatedConditions,
	type RelatedModelClass,
	relatedOptions,
	type RelatedRecord,
	type RelationHost,
	type RelationKind,
} from './shared.ts';

class HasManyThroughRelationQuery<
	TParent extends object,
	ParentKey extends keyof TParent & string,
	TFar extends object,
	FarKey extends keyof TFar & string,
> extends Relation<
	TParent,
	ParentKey,
	TFar,
	FarKey,
	HasManyThroughRelation<TParent, TFar, ParentKey, string, string, keyof TFar & string>,
	RelatedRecord[]
> {
	readonly kind: RelationKind = 'hasManyThrough';

	constructor(
		parent: RelationHost<TParent, ParentKey>,
		private readonly related: RelatedModelClass<TFar, FarKey>,
		relation: HasManyThroughRelation<TParent, TFar, ParentKey, string, string, keyof TFar & string>,
	) {
		super(parent, relation);
	}

	protected model(): RelatedModelClass<TFar, FarKey> {
		return this.related;
	}

	applyEagerLoad(query: TableQuery<TParent, ParentKey>, alias: string): void {
		query.withHasManyThrough(
			alias,
			this.relation,
			new TableQuery(this.related.binding),
			relatedOptions(this.related, this.filters, this.options),
		);
	}

	hydrateEager(row: Record<string, unknown>, alias: string): unknown {
		return this.models(row, alias);
	}

	toExistsClause(parentTable: string): ExistsClause {
		const extra = relatedConditions(
			this.related,
			this.filters,
			this.options,
			[],
			[parentTable, this.relation.throughTable],
		);

		const liveThrough = this.relation.throughDeletedAt
			? ` AND ${qualifyColumn(this.relation.throughTable, this.relation.throughDeletedAt)} IS NULL`
			: '';

		const sql = `SELECT 1 FROM ${extra.source} INNER JOIN ${quoteIdentifier(this.relation.throughTable)} ON ${qualifyColumn(this.relation.throughTable, this.relation.secondLocalKey)} = ${qualifyColumn(extra.target.name, this.relation.secondKey)}${liveThrough} WHERE ${qualifyColumn(this.relation.throughTable, this.relation.firstKey)} = ${qualifyColumn(parentTable, this.relation.localKey)}${extra.sql}`;

		return { sql, params: extra.params, target: extra.target };
	}

	get(): Promise<RelatedRecord[]> {
		return this.all();
	}

	protected constrain(query: RelationModelQuery<TFar, FarKey>): boolean {
		const key = this.parent.get(this.relation.localKey);

		if (key === undefined || key === null) {
			return false;
		}

		const { throughTable, throughDeletedAt, firstKey, secondLocalKey, secondKey } = this.relation;

		query.whereDynamic(
			asWhere<object>({
				[`${throughTable}.${firstKey}`]: key,
				...(throughDeletedAt ? { [`${throughTable}.${throughDeletedAt}`]: null } : {}),
			}),
		);
		query.join(
			`${this.related.binding.table.name}.${secondKey}`,
			`${throughTable}.${secondLocalKey}`,
		);

		return true;
	}
}

export { HasManyThroughRelationQuery };
