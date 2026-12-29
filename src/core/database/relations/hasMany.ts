import { assignableValues } from '../modelAttributes.ts';
import type { HasManyRelation } from '../relationships.ts';
import { TableQuery } from '../tableQuery.ts';

import { ChildRelation } from './childRelation.ts';
import {
	relatedOptions,
	type RelatedRecord,
	relationBinding,
	type RelationKind,
	requireRelationKey,
} from './shared.ts';

class HasManyRelationQuery<
	TParent extends object,
	ParentKey extends keyof TParent & string,
	TChild extends object,
	ChildKey extends keyof TChild & string,
> extends ChildRelation<
	TParent,
	ParentKey,
	TChild,
	ChildKey,
	HasManyRelation<TParent, TChild, ParentKey, keyof TChild & string>,
	RelatedRecord[]
> {
	readonly kind: RelationKind = 'hasMany';

	protected keyColumn(): string {
		return this.relation.foreignKey;
	}

	applyEagerLoad(query: TableQuery<TParent, ParentKey>, alias: string): void {
		const options = relatedOptions(this.related, this.filters, this.options);

		query.withHasMany(alias, this.relation, new TableQuery(this.related.binding), options);
	}

	hydrateEager(row: Record<string, unknown>, alias: string): unknown {
		return this.models(row, alias);
	}

	get(): Promise<RelatedRecord[]> {
		return this.all();
	}

	createMany(records: ReadonlyArray<Record<string, unknown>>): Promise<RelatedRecord[]> {
		return this.terminal(
			async (plan, input) => {
				// One at a time, so keys follow the input order and a failure undoes every insert.
				const key = requireRelationKey(plan.parent.get(plan.relation.localKey));

				const written = await relationBinding(plan.parent).session.transaction(
					async (transaction) => {
						const related = plan.related.on(transaction);

						const created: RelatedRecord[] = [];

						for (const attributes of input.records) {
							created.push(await related.create(attributes, { [plan.keyColumn()]: key }));
						}

						return created;
					},
				);

				return written.map((record) => plan.related.bind(record));
			},
			{ records },
			(input) => ({
				records: input.records.map((record) => assignableValues(this.related, record)),
			}),
		);
	}
}

export { HasManyRelationQuery };
