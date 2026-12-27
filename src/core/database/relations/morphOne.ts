import { capQueryLimit } from '../queryClauses.ts';
import type { MorphOneRelation } from '../relationships.ts';
import { TableQuery } from '../tableQuery.ts';

import { ChildRelation } from './childRelation.ts';
import { relatedOptions, type RelatedRecord, type RelationKind } from './shared.ts';

class MorphOneRelationQuery<
	TParent extends object,
	ParentKey extends keyof TParent & string,
	TChild extends object,
	ChildKey extends keyof TChild & string,
> extends ChildRelation<
	TParent,
	ParentKey,
	TChild,
	ChildKey,
	MorphOneRelation<TParent, TChild, ParentKey, keyof TChild & string, keyof TChild & string>,
	RelatedRecord | null
> {
	readonly kind: RelationKind = 'morphOne';
	protected override maximum = 1;

	protected keyColumn(): string {
		return this.relation.morphIdKey;
	}

	protected override fixedColumns(): Record<string, unknown> {
		return { [this.relation.morphTypeKey]: this.relation.morphType };
	}

	applyEagerLoad(query: TableQuery<TParent, ParentKey>, alias: string): void {
		const options = relatedOptions(this.related, this.filters, this.options);

		options.limit = capQueryLimit(options.limit, this.maximum);

		query.withMorphMany(
			alias,
			{ ...this.relation, type: 'morphMany' },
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

export { MorphOneRelationQuery };
