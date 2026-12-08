import { getBindingPorts } from '#strata-orm-internal';

import { getRepositoryBinding } from '../baseRepository.ts';
import { qualifyColumn, quoteIdentifier } from '../query.ts';
import { snapshotQueryPlan } from '../queryPlanSnapshot.ts';
import type { BelongsToRelation } from '../relationships.ts';
import type { RepositoryQuery } from '../repositoryQuery.ts';
import type { QueryOptions, QueryWhere } from '../types.ts';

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
	type RelationHost,
	type RelationKind,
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

	snapshot() {
		const copy = new BelongsToRelationQuery(
			snapshotHost(this.parent),
			this.related,
			snapshotQueryPlan(this.relation),
		);

		copy.extraWhere = snapshotQueryPlan(this.extraWhere);
		copy.extraOptions = snapshotQueryPlan(this.extraOptions);

		return copy;
	}

	private terminal<V, A = undefined>(
		work: (plan: ReturnType<this['snapshot']>, input: A) => Promise<V>,
		input?: A,
	): Promise<V> {
		const binding = getRepositoryBinding(this.parent.getRepository());

		let plan: ReturnType<this['snapshot']>;

		let captured: A;

		try {
			getBindingPorts(binding).assertActive();
			plan = this.snapshot() as ReturnType<this['snapshot']>;
			captured = snapshotQueryPlan(input as A);
		} catch (error) {
			return binding.run(() => {
				throw error;
			});
		}

		return binding.run(() => work(plan, captured));
	}

	where(where: QueryWhere<TParent>): this {
		this.extraWhere.push({ ...where });

		return this;
	}

	orderBy(orderBy: QueryOptions<TParent>['orderBy']): this {
		this.extraOptions = { ...this.extraOptions, orderBy };

		return this;
	}

	applyEagerLoad(query: RepositoryQuery<TChild, ChildKey>, alias: string): void {
		query.withBelongsTo(
			alias,
			this.relation,
			this.related.repository() as never,
			relatedOptions(this.related, this.extraWhere, this.extraOptions),
		);
	}

	hydrateEager(row: Record<string, unknown>, alias: string): unknown {
		const value = row[alias];

		return value ? this.related.newFromRecord(value as TParent) : value;
	}

	toExistsClause(parentTable: string): ExistsClause {
		const dialect = getRepositoryBinding(this.parent.getRepository()).dialect;

		const relatedTable = this.related.repository().getTable().name;

		const extra = relatedConditions(
			dialect,
			this.related,
			this.extraWhere,
			this.extraOptions,
			[],
			[parentTable],
		);

		const sql = `SELECT 1 FROM ${quoteIdentifier(dialect, relatedTable)}${extra.joins} WHERE ${qualifyColumn(dialect, relatedTable, this.relation.ownerKey)} = ${qualifyColumn(dialect, parentTable, this.relation.foreignKey)}${extra.sql}`;

		return { sql, params: extra.params };
	}

	get(): Promise<RelatedRecord | null> {
		return this.terminal(async (plan, _input) => {
			const query = plan.relatedQuery();

			if (!query) {
				return null;
			}

			const row = await query.first();

			return row ? plan.related.newFromRecord(row as TParent) : null;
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
				return pluckFromQuery(plan.relatedQuery() as never, _input.column, _input.keyBy);
			},
			{ column, keyBy },
		);
	}

	value(column: string): Promise<unknown> {
		return this.terminal(
			async (plan, _input) => {
				return plan.relatedQuery()?.value(_input.column as never) ?? null;
			},
			{ column },
		);
	}

	private relatedQuery(): RepositoryQuery<TParent, ParentKey> | null {
		const foreign = this.parent.get(this.relation.foreignKey);

		if (foreign === null || foreign === undefined) {
			return null;
		}

		return relatedRead(
			this.related,
			getRepositoryBinding(this.parent.getRepository()).session,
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

	associate(owner: { id?: unknown } | RelatedRecord): Promise<void> {
		return this.terminal(
			async (plan, _input) => {
				await plan.parent.getRepository().updateById(plan.parent.id, {
					[plan.relation.foreignKey]: ownerId(_input.owner, plan.relation.ownerKey),
				} as never);
			},
			{ owner },
		);
	}

	dissociate(): Promise<void> {
		return this.terminal(async (plan, _input) => {
			await plan.parent.getRepository().updateById(plan.parent.id, {
				[plan.relation.foreignKey]: null,
			} as never);
		}, {});
	}
}

export { BelongsToRelationQuery };
