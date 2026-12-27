import { getBindingPorts } from '../ormInternal';
import { qualifyColumn, quoteIdentifier } from '../query.ts';
import { snapshotQueryPlan } from '../queryPlanSnapshot.ts';
import type { HasManyThroughRelation } from '../relationships.ts';
import { TableQuery } from '../tableQuery.ts';
import type { QueryOptions, QueryWhere } from '../types.ts';

import {
	asWhere,
	type ExistsClause,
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
	runtimeColumn,
	snapshotHost,
	thenGet,
} from './shared.ts';

class HasManyThroughRelationQuery<
	TParent extends object,
	ParentKey extends keyof TParent & string,
	TFar extends object,
	FarKey extends keyof TFar & string,
> {
	readonly kind: RelationKind = 'hasManyThrough';
	private extraWhere: QueryWhere<TFar>[] = [];
	private extraOptions: Omit<QueryOptions<TFar>, 'where'> = {};

	constructor(
		private readonly parent: RelationHost<TParent, ParentKey>,
		private readonly related: RelatedModelClass<TFar, FarKey>,
		readonly relation: HasManyThroughRelation<
			TParent,
			TFar,
			ParentKey,
			string,
			string,
			keyof TFar & string
		>,
	) {}

	snapshot(): HasManyThroughRelationQuery<TParent, ParentKey, TFar, FarKey> {
		const copy = new HasManyThroughRelationQuery(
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
			plan: HasManyThroughRelationQuery<TParent, ParentKey, TFar, FarKey>,
			input: A,
		) => Promise<V>,
		input: A,
	): Promise<V> {
		const binding = relationBinding(this.parent);

		let plan: HasManyThroughRelationQuery<TParent, ParentKey, TFar, FarKey>;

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

	where(where: QueryWhere<TFar>): this {
		this.extraWhere.push(relationFilter(where));

		return this;
	}

	orderBy(orderBy: QueryOptions<TFar>['orderBy']): this {
		this.extraOptions = { ...this.extraOptions, orderBy };

		return this;
	}

	limit(limit: number): this {
		this.extraOptions = { ...this.extraOptions, limit };

		return this;
	}

	applyEagerLoad(query: TableQuery<TParent, ParentKey>, alias: string): void {
		query.withHasManyThrough(
			alias,
			this.relation,
			new TableQuery(this.related.binding),
			relatedOptions(this.related, this.extraWhere, this.extraOptions),
		);
	}

	hydrateEager(row: Record<string, unknown>, alias: string): unknown {
		const value = row[alias] ?? [];

		// The eager loader stores the related rows it loaded under the alias.
		const rows: readonly object[] = Array.isArray(value) ? value : [];

		return rows.map((item) => this.related.newFromTrustedRecord(item));
	}

	toExistsClause(parentTable: string): ExistsClause {
		const dialect = relationBinding(this.parent).dialect;

		const extra = relatedConditions(
			dialect,
			this.related,
			this.extraWhere,
			this.extraOptions,
			[],
			[parentTable, this.relation.throughTable],
		);

		const liveThrough = this.relation.throughDeletedAt
			? ` AND ${qualifyColumn(dialect, this.relation.throughTable, this.relation.throughDeletedAt)} IS NULL`
			: '';

		const sql = `SELECT 1 FROM ${extra.source} INNER JOIN ${quoteIdentifier(dialect, this.relation.throughTable)} ON ${qualifyColumn(dialect, this.relation.throughTable, this.relation.secondLocalKey)} = ${qualifyColumn(dialect, extra.target.name, this.relation.secondKey)}${liveThrough}${extra.joins} WHERE ${qualifyColumn(dialect, this.relation.throughTable, this.relation.firstKey)} = ${qualifyColumn(dialect, parentTable, this.relation.localKey)}${extra.sql}`;

		return { sql, params: extra.params, target: extra.target };
	}

	get(): Promise<RelatedRecord[]> {
		return this.terminal(async (plan, _input) => {
			const rows = (await plan.scopedQuery()?.get()) ?? [];

			return rows.map((row) => plan.related.newFromRecord(row));
		}, {});
	}

	first(): Promise<RelatedRecord | null> {
		return this.terminal(async (plan, _input) => {
			const row = await plan.scopedQuery()?.first();

			return row ? plan.related.newFromRecord(row) : null;
		}, {});
	}

	count(): Promise<number> {
		return this.terminal(async (plan, _input) => {
			return plan.scopedQuery()?.count() ?? 0;
		}, {});
	}

	async pluck(column: string): Promise<unknown[]>;
	async pluck(column: string, keyBy: string): Promise<Map<unknown, unknown>>;
	pluck(column: string, keyBy?: string): Promise<unknown[] | Map<unknown, unknown>> {
		return this.terminal(
			async (plan, _input) => {
				return pluckFromQuery(plan.scopedQuery(), _input.column, _input.keyBy);
			},
			{ column, keyBy },
		);
	}

	value(column: string): Promise<unknown> {
		return this.terminal(
			async (plan, _input) => {
				return plan.scopedQuery()?.value(runtimeColumn<TFar>(_input.column)) ?? null;
			},
			{ column },
		);
	}

	private scopedQuery(): TableQuery<TFar, FarKey> | null {
		const key = this.parent.get(this.relation.localKey);

		if (key === undefined || key === null) {
			return null;
		}

		const { throughTable, throughDeletedAt, firstKey, secondLocalKey, secondKey } = this.relation;

		const query = relatedRead(
			this.related,
			relationBinding(this.parent),
			asWhere<TFar>({
				[`${throughTable}.${firstKey}`]: key,
				...(throughDeletedAt ? { [`${throughTable}.${throughDeletedAt}`]: null } : {}),
			}),
			this.extraWhere,
			this.extraOptions,
		);

		if (query.getOptions().joins?.some((join) => join.table === throughTable)) {
			throw new Error(
				'A relation query joins the through table twice; use an explicitly aliased correlated predicate instead.',
			);
		}

		return query.join(
			`${this.related.binding.table.name}.${secondKey}`,
			`${throughTable}.${secondLocalKey}`,
		);
	}

	// biome-ignore lint/suspicious/noThenProperty: relation queries are thenable (`await department.applications()`).
	then(
		onfulfilled?: ((value: RelatedRecord[]) => unknown) | null,
		onrejected?: ((reason: unknown) => unknown) | null,
	): Promise<unknown> {
		return thenGet(() => this.get(), onfulfilled, onrejected);
	}
}

export { HasManyThroughRelationQuery };
