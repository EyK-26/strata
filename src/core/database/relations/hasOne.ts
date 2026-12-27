import { capQueryLimit } from '../queryClauses.ts';
import type { HasOneRelation } from '../relationships.ts';
import { TableQuery } from '../tableQuery.ts';

import { ChildRelation } from './childRelation.ts';
import { relatedOptions, type RelatedRecord, type RelationKind } from './shared.ts';

class HasOneRelationQuery<
	TParent extends object,
	ParentKey extends keyof TParent & string,
	TChild extends object,
	ChildKey extends keyof TChild & string,
> extends ChildRelation<
	TParent,
	ParentKey,
	TChild,
	ChildKey,
	HasOneRelation<TParent, TChild, ParentKey, keyof TChild & string>,
	RelatedRecord | null
> {
	readonly kind: RelationKind = 'hasOne';
	protected override maximum = 1;

	protected keyColumn(): string {
		return this.relation.foreignKey;
	}

	latestOfMany(column?: keyof TChild & string): this {
		return this.oneOfMany(column, 'desc');
	}
	oldestOfMany(column?: keyof TChild & string): this {
		return this.oneOfMany(column, 'asc');
	}
	private oneOfMany(column: (keyof TChild & string) | undefined, direction: 'desc' | 'asc'): this {
		const primary = this.related.binding.table.primaryKey;

		const key = { column: primary, direction };

		return this.orderBy(
			column !== undefined && column !== primary ? [{ column, direction }, key] : [key],
		);
	}

	applyEagerLoad(query: TableQuery<TParent, ParentKey>, alias: string): void {
		const options = relatedOptions(this.related, this.filters, this.options);

		options.limit = capQueryLimit(options.limit, this.maximum);

		query.withHasMany(
			alias,
			{ ...this.relation, type: 'hasMany' },
			new TableQuery(this.related.binding),
			options,
		);
	}

	hydrateEager(row: Record<string, unknown>, alias: string): unknown {
		return this.models(row, alias)[0];
	}

	get(): Promise<RelatedRecord | null> {
		return this.first();
	}
}

export { HasOneRelationQuery };
