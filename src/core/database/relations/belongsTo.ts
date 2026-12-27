import { RecordNotFoundError } from '../errors';
import type { Model } from '../model.ts';
import { followModel, inspectModelState } from '../modelAccess.ts';
import { qualifyColumn } from '../querySql.ts';
import type { BelongsToRelation } from '../relationships.ts';
import { keyWhere } from '../tablePorts.ts';
import { TableQuery } from '../tableQuery.ts';
import { updateRowById } from '../tableWrites.ts';
import type { UpdateValues } from '../types.ts';

import { Relation, type RelationModelQuery } from './relation.ts';
import {
	asWhere,
	type ExistsClause,
	ownerId,
	relatedConditions,
	type RelatedModelClass,
	relatedOptions,
	type RelatedRecord,
	relationBinding,
	type RelationHost,
	type RelationKind,
	requireRelationKey,
} from './shared.ts';

class BelongsToRelationQuery<
	TChild extends object,
	ChildKey extends keyof TChild & string,
	TParent extends object,
	ParentKey extends keyof TParent & string,
> extends Relation<
	TChild,
	ChildKey,
	TParent,
	ParentKey,
	BelongsToRelation<TChild, TParent, keyof TChild & string, ParentKey>,
	RelatedRecord | null
> {
	readonly kind: RelationKind = 'belongsTo';

	constructor(
		parent: RelationHost<TChild, ChildKey>,
		private readonly related: RelatedModelClass<TParent, ParentKey>,
		relation: BelongsToRelation<TChild, TParent, keyof TChild & string, ParentKey>,
	) {
		super(parent, relation);
	}

	protected model(): RelatedModelClass<TParent, ParentKey> {
		return this.related;
	}

	applyEagerLoad(query: TableQuery<TChild, ChildKey>, alias: string): void {
		query.withBelongsTo(
			alias,
			this.relation,
			new TableQuery(this.related.binding),
			relatedOptions(this.related, this.filters, this.options),
		);
	}

	hydrateEager(row: Record<string, unknown>, alias: string): unknown {
		const value = row[alias];

		// The eager loader stores the loaded parent row, or undefined when there is none.
		return typeof value === 'object' && value !== null
			? this.related.newFromTrustedRecord(value)
			: value;
	}

	forOwner<R extends object, K extends keyof R & string>(owner: Model<R, K>): this {
		if (!Object.is(followModel(owner), this.related.binding) || !owner.$exists) {
			throw new TypeError('Expected a persisted owner bound to this relation and session.');
		}

		const key = this.relation.ownerKey;

		const id = Reflect.get(inspectModelState(owner).original, key);

		return this.where(keyWhere({ [key]: requireRelationKey(id) }));
	}

	toExistsClause(parentTable: string): ExistsClause {
		const extra = relatedConditions(this.related, this.filters, this.options, [], [parentTable]);

		const sql = `SELECT 1 FROM ${extra.source} WHERE ${qualifyColumn(extra.target.name, this.relation.ownerKey)} = ${qualifyColumn(parentTable, this.relation.foreignKey)}${extra.sql}`;

		return { sql, params: extra.params, target: extra.target };
	}

	get(): Promise<RelatedRecord | null> {
		return this.first();
	}

	protected constrain(query: RelationModelQuery<TParent, ParentKey>): boolean {
		const foreign = this.parent.get(this.relation.foreignKey);

		if (foreign === null || foreign === undefined) {
			return false;
		}

		query.whereDynamic(asWhere<object>({ [this.relation.ownerKey]: foreign }));

		return true;
	}

	/**
	 * The one-column foreign-key write behind associate() and dissociate(). Its value is an owner
	 * key read at runtime (or null), which the child's attribute type cannot prove fits
	 * `TChild[foreignKey]`; the database enforces the column type when the update runs.
	 */
	private foreignKeyChange(value: unknown): UpdateValues<TChild, ChildKey> {
		return { [this.relation.foreignKey]: value } as UpdateValues<TChild, ChildKey>;
	}

	associate(owner: { id?: unknown } | RelatedRecord): Promise<void> {
		return this.terminal(
			async (plan, _input) => {
				const row = await updateRowById(
					relationBinding(plan.parent),
					requireRelationKey(plan.parent.id),
					plan.foreignKeyChange(ownerId(_input.owner, plan.relation.ownerKey)),
				);

				if (!row) {
					throw new RecordNotFoundError();
				}

				if ('acceptRelatedWrite' in plan.parent) {
					plan.parent.acceptRelatedWrite?.(row, plan.relation.foreignKey);
				}
			},
			{ owner },
		);
	}

	dissociate(): Promise<void> {
		return this.terminal(async (plan, _input) => {
			const row = await updateRowById(
				relationBinding(plan.parent),
				requireRelationKey(plan.parent.id),
				plan.foreignKeyChange(null),
			);

			if (!row) {
				throw new RecordNotFoundError();
			}

			if ('acceptRelatedWrite' in plan.parent) {
				plan.parent.acceptRelatedWrite?.(row, plan.relation.foreignKey);
			}
		}, {});
	}
}

export { BelongsToRelationQuery };
