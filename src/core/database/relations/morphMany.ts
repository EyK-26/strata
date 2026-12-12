import { getBindingPorts } from '#strata-orm-internal';

import { getRepositoryBinding } from '../baseRepository.ts';
import { qualifyColumn, quoteIdentifier } from '../query.ts';
import { assertDefinedWhere } from '../queryWhere.ts';
import { snapshotQueryPlan } from '../queryPlanSnapshot.ts';
import type { MorphManyRelation } from '../relationships.ts';
import type { RepositoryQuery } from '../repositoryQuery.ts';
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
	type RelationHost,
	type RelationKind,
	requireRelationKey,
	runtimeColumn,
	snapshotHost,
	thenGet,
} from './shared.ts';

class MorphManyRelationQuery<
	TParent extends object,
	ParentKey extends keyof TParent & string,
	TChild extends object,
	ChildKey extends keyof TChild & string,
> {
	readonly kind: RelationKind = 'morphMany';
	private extraWhere: QueryWhere<TChild>[] = [];
	private extraOptions: Omit<QueryOptions<TChild>, 'where'> = {};

	constructor(
		private readonly parent: RelationHost<TParent, ParentKey>,
		private readonly related: RelatedModelClass<TChild, ChildKey>,
		readonly relation: MorphManyRelation<
			TParent,
			TChild,
			ParentKey,
			keyof TChild & string,
			keyof TChild & string
		>,
	) {}

	snapshot(): MorphManyRelationQuery<TParent, ParentKey, TChild, ChildKey> {
		const copy = new MorphManyRelationQuery(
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
			plan: MorphManyRelationQuery<TParent, ParentKey, TChild, ChildKey>,
			input: A,
		) => Promise<V>,
		input: A,
	): Promise<V> {
		const binding = getRepositoryBinding(this.parent.getRepository());

		let plan: MorphManyRelationQuery<TParent, ParentKey, TChild, ChildKey>;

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

	where(where: QueryWhere<TChild>): this {
		assertDefinedWhere(where);
		this.extraWhere.push({ ...where });

		return this;
	}

	applyEagerLoad(query: RepositoryQuery<TParent, ParentKey>, alias: string): void {
		query.withMorphMany(
			alias,
			this.relation,
			this.related.repository(),
			relatedOptions(this.related, this.extraWhere, this.extraOptions),
		);
	}

	hydrateEager(row: Record<string, unknown>, alias: string): RelatedRecord[] {
		const value = row[alias] ?? [];

		// The eager loader stores the related rows it loaded under the alias.
		const rows: readonly object[] = Array.isArray(value) ? value : [];

		return rows.map((item) => this.related.newFromTrustedRecord(item));
	}

	toExistsClause(parentTable: string): ExistsClause {
		const dialect = getRepositoryBinding(this.parent.getRepository()).dialect;

		const childTable = this.related.repository().getTable().name;

		const extra = relatedConditions(
			dialect,
			this.related,
			[
				asWhere<TChild>({ [this.relation.morphTypeKey]: this.relation.morphType }),
				...this.extraWhere,
			],
			this.extraOptions,
			[],
			[parentTable],
		);

		const sql = `SELECT 1 FROM ${quoteIdentifier(dialect, childTable)}${extra.joins} WHERE ${qualifyColumn(dialect, childTable, this.relation.morphIdKey)} = ${qualifyColumn(dialect, parentTable, this.relation.localKey)}${extra.sql}`;

		return { sql, params: extra.params };
	}

	private scopedQuery(): RepositoryQuery<TChild, ChildKey> | null {
		const key = this.parent.get(this.relation.localKey);

		if (key === undefined || key === null) {
			return null;
		}

		return relatedRead(
			this.related,
			getRepositoryBinding(this.parent.getRepository()).session,
			asWhere<TChild>({
				[this.relation.morphTypeKey]: this.relation.morphType,
				[this.relation.morphIdKey]: key,
			}),
			this.extraWhere,
		);
	}

	get(): Promise<RelatedRecord[]> {
		return this.terminal(async (plan, _input) => {
			const rows = (await plan.scopedQuery()?.get()) ?? [];

			return rows.map((row) => plan.related.newFromRecord(row));
		}, {});
	}

	first(): Promise<RelatedRecord | null> {
		return this.terminal(async (plan, _input) => {
			const rows = await plan.get();

			return rows[0] ?? null;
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
				return plan.scopedQuery()?.value(runtimeColumn<TChild>(_input.column)) ?? null;
			},
			{ column },
		);
	}

	// biome-ignore lint/suspicious/noThenProperty: relation queries are thenable (`await user.applications()`).
	then(
		onfulfilled?: ((value: RelatedRecord[]) => unknown) | null,
		onrejected?: ((reason: unknown) => unknown) | null,
	): Promise<unknown> {
		return thenGet(() => this.get(), onfulfilled, onrejected);
	}

	create(attributes: Record<string, unknown> = {}): Promise<RelatedRecord> {
		return this.terminal(
			async (plan, _input) => {
				return plan.related.create(_input.attributes, {
					[plan.relation.morphTypeKey]: plan.relation.morphType,
					[plan.relation.morphIdKey]: requireRelationKey(plan.parent.get(plan.relation.localKey)),
				});
			},
			{ attributes },
		);
	}
}

export { MorphManyRelationQuery };
