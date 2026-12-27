import { Model, saveRelatedModel } from '../model.ts';
import { followModel } from '../modelAccess.ts';
import { getBindingPorts } from '../ormInternal';
import { qualifyColumn } from '../query.ts';
import { capQueryLimit } from '../queryClauses.ts';
import { snapshotQueryPlan } from '../queryPlanSnapshot.ts';
import type { HasManyRelation } from '../relationships.ts';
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
	requireRelationKey,
	runtimeColumn,
	snapshotHost,
	thenGet,
} from './shared.ts';

class HasManyRelationQuery<
	TParent extends object,
	ParentKey extends keyof TParent & string,
	TChild extends object,
	ChildKey extends keyof TChild & string,
> {
	readonly kind: RelationKind = 'hasMany';
	private extraWhere: QueryWhere<TChild>[] = [];
	private extraOptions: Omit<QueryOptions<TChild>, 'where'> = {};

	constructor(
		private readonly parent: RelationHost<TParent, ParentKey>,
		private readonly related: RelatedModelClass<TChild, ChildKey>,
		readonly relation: HasManyRelation<TParent, TChild, ParentKey, keyof TChild & string>,
		private readonly maximum?: number,
	) {}

	snapshot(): HasManyRelationQuery<TParent, ParentKey, TChild, ChildKey> {
		const copy = new HasManyRelationQuery(
			snapshotHost(this.parent),
			this.related,
			snapshotQueryPlan(this.relation),
			this.maximum,
		);

		copy.extraWhere = snapshotQueryPlan(this.extraWhere);
		copy.extraOptions = snapshotQueryPlan(this.extraOptions);

		return copy;
	}

	private terminal<V, A>(
		work: (
			plan: HasManyRelationQuery<TParent, ParentKey, TChild, ChildKey>,
			input: A,
		) => Promise<V>,
		input: A,
	): Promise<V> {
		const binding = relationBinding(this.parent);

		let plan: HasManyRelationQuery<TParent, ParentKey, TChild, ChildKey>;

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
		this.extraWhere.push(relationFilter(where));

		return this;
	}

	orderBy(orderBy: QueryOptions<TChild>['orderBy']): this {
		this.extraOptions = { ...this.extraOptions, orderBy };

		return this;
	}

	limit(limit: number): this {
		this.extraOptions = { ...this.extraOptions, limit };

		return this;
	}

	applyEagerLoad(query: TableQuery<TParent, ParentKey>, alias: string): void {
		const options = relatedOptions(this.related, this.extraWhere, this.extraOptions);

		if (this.maximum !== undefined) {
			options.limit = capQueryLimit(options.limit, this.maximum);
		}

		query.withHasMany(alias, this.relation, new TableQuery(this.related.binding), options);
	}

	hydrateEager(row: Record<string, unknown>, alias: string): RelatedRecord[] {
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
			[parentTable],
		);

		const sql = `SELECT 1 FROM ${extra.source}${extra.joins} WHERE ${qualifyColumn(dialect, extra.target.name, this.relation.foreignKey)} = ${qualifyColumn(dialect, parentTable, this.relation.localKey)}${extra.sql}`;

		return { sql, params: extra.params, target: extra.target };
	}

	private scopedQuery(): TableQuery<TChild, ChildKey> | null {
		const key = this.parent.get(this.relation.localKey);

		if (key === undefined || key === null) {
			return null;
		}

		const query = relatedRead(
			this.related,
			relationBinding(this.parent),
			asWhere<TChild>({ [this.relation.foreignKey]: key }),
			this.extraWhere,
			this.extraOptions,
		);

		if (this.maximum !== undefined) {
			query.limit(capQueryLimit(query.getOptions().limit, this.maximum));
		}

		return query;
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
					[plan.relation.foreignKey]: requireRelationKey(plan.parent.get(plan.relation.localKey)),
				});
			},
			{ attributes },
		);
	}

	save(related: Model<TChild, ChildKey> | Record<string, unknown>): Promise<RelatedRecord> {
		let plan: HasManyRelationQuery<TParent, ParentKey, TChild, ChildKey>;

		const binding = relationBinding(this.parent);

		try {
			plan = this.snapshot();

			if (related instanceof Model) {
				const source = followModel(related);

				if (source.session !== binding.session) {
					throw new TypeError('Related model requires the exact active session.');
				}

				return saveRelatedModel(related, {
					[plan.relation.foreignKey]: requireRelationKey(plan.parent.get(plan.relation.localKey)),
				});
			}
		} catch (error) {
			return binding.run(() => {
				throw error;
			});
		}

		return plan.create(related);
	}

	createMany(records: ReadonlyArray<Record<string, unknown>>): Promise<RelatedRecord[]> {
		return this.terminal(
			async (plan, _input) => {
				// One at a time, so keys follow the input order and a failure undoes every insert.
				const key = requireRelationKey(plan.parent.get(plan.relation.localKey));

				const written = await relationBinding(plan.parent).session.transaction(
					async (transaction) => {
						const related = plan.related.on(transaction);

						const created: RelatedRecord[] = [];

						for (const attributes of _input.records) {
							created.push(await related.create(attributes, { [plan.relation.foreignKey]: key }));
						}

						return created;
					},
				);

				return written.map((record) => plan.related.bind(record));
			},
			{ records },
		);
	}
}

export { HasManyRelationQuery };
