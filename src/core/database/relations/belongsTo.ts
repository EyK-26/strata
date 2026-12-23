import { RecordNotFoundError } from '@getstrata/core/database/errors';

import { getBindingPorts } from '#strata-orm-internal';

import type { Model } from '../model.ts';
import { getModelBinding, inspectModelState } from '../modelAccess.ts';
import { qualifyColumn, quoteIdentifier } from '../query.ts';
import { snapshotQueryPlan } from '../queryPlanSnapshot.ts';
import type { BelongsToRelation } from '../relationships.ts';
import { keyWhere } from '../tablePorts.ts';
import { TableQuery } from '../tableQuery.ts';
import { updateRowById } from '../tableWrites.ts';
import type { QueryOptions, QueryWhere, UpdateValues } from '../types.ts';

import {
	asWhere,
	type ExistsClause,
	ownerId,
	pluckFromQuery,
	relatedConditions,
	type RelatedModelClass,
	relatedOptions,
	relatedRead,
	type RelatedRecord,
	relationBinding,
	relationFilter,
	type RelationHost,
	type RelationKind,
	requireRelationKey,
	runtimeColumn,
	snapshotHost,
	thenGet,
} from './shared.ts';

class BelongsToRelationQuery<
	TChild extends object,
	ChildKey extends keyof TChild & string,
	TParent extends object,
	ParentKey extends keyof TParent & string,
> {
	readonly kind: RelationKind = 'belongsTo';
	private extraWhere: QueryWhere<TParent>[] = [];
	private extraOptions: Omit<QueryOptions<TParent>, 'where'> = {};

	constructor(
		private readonly parent: RelationHost<TChild, ChildKey>,
		private readonly related: RelatedModelClass<TParent, ParentKey>,
		readonly relation: BelongsToRelation<TChild, TParent, keyof TChild & string, ParentKey>,
	) {}

	snapshot(): BelongsToRelationQuery<TChild, ChildKey, TParent, ParentKey> {
		const copy = new BelongsToRelationQuery(
			snapshotHost(this.parent),
			this.related,
			snapshotQueryPlan(this.relation),
		);

		copy.extraWhere = snapshotQueryPlan(this.extraWhere);
		copy.extraOptions = snapshotQueryPlan(this.extraOptions);

		return copy;
	}

	private terminal<V, A>(
		work: (
			plan: BelongsToRelationQuery<TChild, ChildKey, TParent, ParentKey>,
			input: A,
		) => Promise<V>,
		input: A,
	): Promise<V> {
		const binding = relationBinding(this.parent);

		let plan: BelongsToRelationQuery<TChild, ChildKey, TParent, ParentKey>;

		let captured: A;

		try {
			getBindingPorts(binding).assertActive();
			plan = this.snapshot();
			captured = snapshotQueryPlan(input);
		} catch (error) {
			return binding.run(() => {
				throw error;
			});
		}

		return binding.run(() => work(plan, captured));
	}

	where(where: QueryWhere<TParent>): this {
		this.extraWhere.push(relationFilter(where));

		return this;
	}

	orderBy(orderBy: QueryOptions<TParent>['orderBy']): this {
		this.extraOptions = { ...this.extraOptions, orderBy };

		return this;
	}

	applyEagerLoad(query: TableQuery<TChild, ChildKey>, alias: string): void {
		query.withBelongsTo(
			alias,
			this.relation,
			new TableQuery(this.related.binding),
			relatedOptions(this.related, this.extraWhere, this.extraOptions),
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
		if (!Object.is(getModelBinding(owner), this.related.binding) || !owner.$exists) {
			throw new TypeError('Expected a persisted owner bound to this relation and session.');
		}

		const key = this.relation.ownerKey;

		const id = Reflect.get(inspectModelState(owner).original, key);

		return this.where(keyWhere({ [key]: requireRelationKey(id) }));
	}

	toExistsClause(parentTable: string): ExistsClause {
		const dialect = relationBinding(this.parent).dialect;

		const relatedTable = this.related.binding.table.name;

		const extra = relatedConditions(
			dialect,
			this.related,
			this.extraWhere,
			this.extraOptions,
			[],
			[parentTable],
		);

		const sql = `SELECT 1 FROM ${quoteIdentifier(dialect, relatedTable)}${extra.joins} WHERE ${qualifyColumn(dialect, relatedTable, this.relation.ownerKey)} = ${qualifyColumn(dialect, parentTable, this.relation.foreignKey)}${extra.sql}`;

		return { sql, params: extra.params, target: this.related.binding.table };
	}

	get(): Promise<RelatedRecord | null> {
		return this.terminal(async (plan, _input) => {
			const query = plan.relatedQuery();

			if (!query) {
				return null;
			}

			const row = await query.first();

			return row ? plan.related.newFromRecord(row) : null;
		}, {});
	}

	first(): Promise<RelatedRecord | null> {
		return this.terminal(async (plan, _input) => {
			return plan.get();
		}, {});
	}

	async pluck(column: string): Promise<unknown[]>;
	async pluck(column: string, keyBy: string): Promise<Map<unknown, unknown>>;
	pluck(column: string, keyBy?: string): Promise<unknown[] | Map<unknown, unknown>> {
		return this.terminal(
			async (plan, _input) => {
				return pluckFromQuery(plan.relatedQuery(), _input.column, _input.keyBy);
			},
			{ column, keyBy },
		);
	}

	value(column: string): Promise<unknown> {
		return this.terminal(
			async (plan, _input) => {
				return plan.relatedQuery()?.value(runtimeColumn<TParent>(_input.column)) ?? null;
			},
			{ column },
		);
	}

	private relatedQuery(): TableQuery<TParent, ParentKey> | null {
		const foreign = this.parent.get(this.relation.foreignKey);

		if (foreign === null || foreign === undefined) {
			return null;
		}

		return relatedRead(
			this.related,
			relationBinding(this.parent),
			asWhere<TParent>({ [this.relation.ownerKey]: foreign }),
			this.extraWhere,
			this.extraOptions,
		);
	}

	// biome-ignore lint/suspicious/noThenProperty: relation queries are thenable (`await user.applications()`).
	then(
		onfulfilled?: ((value: RelatedRecord | null) => unknown) | null,
		onrejected?: ((reason: unknown) => unknown) | null,
	): Promise<unknown> {
		return thenGet(() => this.get(), onfulfilled, onrejected);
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
