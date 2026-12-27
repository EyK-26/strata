import { qualifyColumn } from '../querySql.ts';
import type { MorphToRelation } from '../relationships.ts';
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
} from './shared.ts';

class MorphToRelationQuery<
	TChild extends object,
	ChildKey extends keyof TChild & string,
> extends Relation<
	TChild,
	ChildKey,
	Record<string, unknown>,
	'id',
	MorphToRelation<TChild, keyof TChild & string, keyof TChild & string>,
	RelatedRecord | null
> {
	readonly kind: 'morphTo' = 'morphTo';

	constructor(
		parent: RelationHost<TChild, ChildKey>,
		private readonly relatedByType: Record<
			string,
			RelatedModelClass<Record<string, unknown>, 'id'>
		>,
		relation: MorphToRelation<TChild, keyof TChild & string, keyof TChild & string>,
	) {
		super(parent, relation);
	}

	applyEagerLoad(query: TableQuery<TChild, ChildKey>, alias: string): void {
		const tables = new Map(
			Object.entries(this.relatedByType).map(([type, model]) => [
				type,
				new TableQuery(model.binding),
			]),
		);

		query.withMorphTo(
			alias,
			this.relation,
			tables,
			{},
			new Map(
				Object.entries(this.relatedByType).map(([type, model]) => [
					type,
					relatedOptions(model, this.filters, this.options),
				]),
			),
		);
	}

	hydrateEager(row: Record<string, unknown>, alias: string): unknown {
		const value = row[alias];

		// The eager loader found the target through the model registered for the row's type.
		return typeof value === 'object' && value !== null
			? this.relatedByType[String(row[this.relation.morphTypeKey])]?.newFromTrustedRecord(value)
			: value;
	}

	toExistsClause(parentTable: string): ExistsClause {
		const params: unknown[] = [];

		const type = this.parent.get(this.relation.morphTypeKey);

		if (type !== undefined && type !== null && !this.relatedByType[String(type)]) {
			return { sql: 'SELECT 1 WHERE 1 = 0', params };
		}

		const branches = Object.entries(this.relatedByType).map(([type, related]) => {
			params.push(type);
			const discriminator = `$${params.length}`;

			const table = related.binding.table;

			const extra = relatedConditions(related, this.filters, {}, params, [parentTable]);

			return `(${qualifyColumn(parentTable, this.relation.morphTypeKey)} = ${discriminator} AND EXISTS (SELECT 1 FROM ${extra.source} WHERE ${qualifyColumn(extra.target.name, table.primaryKey)} = ${qualifyColumn(parentTable, this.relation.morphIdKey)}${extra.sql}))`;
		});

		return {
			sql: `SELECT 1 WHERE ${branches.length > 0 ? branches.join(' OR ') : '1 = 0'}`,
			params,
		};
	}

	get(): Promise<RelatedRecord | null> {
		return this.first();
	}

	protected model(): RelatedModelClass<Record<string, unknown>, 'id'> | undefined {
		const type = String(this.parent.get(this.relation.morphTypeKey) ?? '');

		return this.relatedByType[type];
	}

	protected constrain(query: RelationModelQuery<Record<string, unknown>, 'id'>): boolean {
		const id = this.parent.get(this.relation.morphIdKey);

		const related = this.model();

		if (!related || id === null || id === undefined) {
			return false;
		}

		query.whereDynamic(asWhere<object>({ [related.binding.table.primaryKey]: id }));

		return true;
	}
}

export { MorphToRelationQuery };
