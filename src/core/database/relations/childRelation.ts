import type { Model } from '../model.ts';
import { followModel, isModel, saveRelatedModel } from '../modelAccess.ts';
import { assignableValues } from '../modelAttributes.ts';
import { getBindingPorts, takeInput } from '../ormInternal';
import { qualifyColumn } from '../querySql.ts';

import { Relation, type RelationModelQuery } from './relation.ts';
import {
	asWhere,
	type ExistsClause,
	relatedConditions,
	type RelatedModelClass,
	type RelatedRecord,
	relationBinding,
	type RelationHost,
	requireRelationKey,
} from './shared.ts';

/** A relation whose related rows hold the owner's key: hasOne, hasMany and their morph forms. */
abstract class ChildRelation<
	TParent extends object,
	ParentKey extends keyof TParent & string,
	TChild extends object,
	ChildKey extends keyof TChild & string,
	TRelation extends { readonly name: string; readonly localKey: keyof TParent & string },
	TResult,
> extends Relation<TParent, ParentKey, TChild, ChildKey, TRelation, TResult> {
	constructor(
		parent: RelationHost<TParent, ParentKey>,
		protected readonly related: RelatedModelClass<TChild, ChildKey>,
		relation: TRelation,
	) {
		super(parent, relation);
	}

	/** The related column that holds the owner's key. */
	protected abstract keyColumn(): string;
	/** Columns every related row of this relation carries besides the key: a morph type. */
	protected fixedColumns(): Record<string, unknown> {
		return {};
	}

	protected model(): RelatedModelClass<TChild, ChildKey> {
		return this.related;
	}

	private link(key: unknown): Record<string, unknown> {
		return { ...this.fixedColumns(), [this.keyColumn()]: key };
	}

	protected constrain(query: RelationModelQuery<TChild, ChildKey>): boolean {
		const key = this.parent.get(this.relation.localKey);

		if (key === undefined || key === null) {
			return false;
		}

		query.whereDynamic(asWhere<object>(this.link(key)));

		return true;
	}

	toExistsClause(parentTable: string): ExistsClause {
		const fixed = this.fixedColumns();

		const extra = relatedConditions(
			this.related,
			[...(Object.keys(fixed).length ? [asWhere<TChild>(fixed)] : []), ...this.filters],
			this.options,
			[],
			[parentTable],
		);

		const sql = `SELECT 1 FROM ${extra.source} WHERE ${qualifyColumn(extra.target.name, this.keyColumn())} = ${qualifyColumn(parentTable, this.relation.localKey)}${extra.sql}`;

		return { sql, params: extra.params, target: extra.target };
	}

	create(attributes: Record<string, unknown> = {}): Promise<RelatedRecord> {
		return this.terminal(
			async (plan, input) =>
				plan.related.create(
					input.attributes,
					plan.link(requireRelationKey(plan.parent.get(plan.relation.localKey))),
				),
			{ attributes },
			(input) => ({ attributes: assignableValues(this.related, input.attributes) }),
		);
	}

	save(related: Model<TChild, ChildKey> | Record<string, unknown>): Promise<RelatedRecord> {
		if (!isModel<TChild, ChildKey>(related)) {
			return this.create(related);
		}

		return takeInput(
			() => {
				getBindingPorts(relationBinding(this.parent)).assertActive();

				if (followModel(related).session !== relationBinding(this.parent).session) {
					throw new TypeError('Related model requires the exact active session.');
				}

				return this.link(requireRelationKey(this.parent.get(this.relation.localKey)));
			},
			(link) => saveRelatedModel(related, link),
		);
	}
}

export { ChildRelation };
