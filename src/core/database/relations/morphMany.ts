import type { MorphManyRelation } from '../relationships.ts';
import { TableQuery } from '../tableQuery.ts';

import { ChildRelation } from './childRelation.ts';
import { relatedOptions, type RelatedRecord, type RelationKind } from './shared.ts';

class MorphManyRelationQuery<
	TParent extends object,
	ParentKey extends keyof TParent & string,
	TChild extends object,
	ChildKey extends keyof TChild & string,
> extends ChildRelation<
	TParent,
	ParentKey,
	TChild,
	ChildKey,
	MorphManyRelation<TParent, TChild, ParentKey, keyof TChild & string, keyof TChild & string>,
	RelatedRecord[]
> {
	readonly kind: RelationKind = 'morphMany';

	protected keyColumn(): string {
		return this.relation.morphIdKey;
	}

	protected override fixedColumns(): Record<string, unknown> {
		return { [this.relation.morphTypeKey]: this.relation.morphType };
	}

	applyEagerLoad(query: TableQuery<TParent, ParentKey>, alias: string): void {
		const options = relatedOptions(this.related, this.filters, this.options);

		query.withMorphMany(alias, this.relation, new TableQuery(this.related.binding), options);
	}

	hydrateEager(row: Record<string, unknown>, alias: string): unknown {
		return this.models(row, alias);
	}

	get(): Promise<RelatedRecord[]> {
		return this.all();
	}
}

export { MorphManyRelationQuery };
