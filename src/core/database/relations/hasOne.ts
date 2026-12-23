import { getBindingPorts } from '#strata-orm-internal';

import type { Model } from '../model.ts';
import { snapshotQueryPlan } from '../queryPlanSnapshot.ts';
import type { HasOneRelation } from '../relationships.ts';
import type { TableQuery } from '../tableQuery.ts';
import type { QueryOptions, QueryWhere } from '../types.ts';

import { HasManyRelationQuery } from './hasMany.ts';
import {
	type ExistsClause,
	type RelatedModelClass,
	type RelatedRecord,
	relationBinding,
	type RelationHost,
	type RelationKind,
	snapshotHost,
	thenGet,
} from './shared.ts';

class HasOneRelationQuery<
	TParent extends object,
	ParentKey extends keyof TParent & string,
	TChild extends object,
	ChildKey extends keyof TChild & string,
> {
	readonly kind: RelationKind = 'hasOne';
	private inner: HasManyRelationQuery<TParent, ParentKey, TChild, ChildKey>;

	constructor(
		private readonly parent: RelationHost<TParent, ParentKey>,
		private readonly related: RelatedModelClass<TChild, ChildKey>,
		readonly relation: HasOneRelation<TParent, TChild, ParentKey, keyof TChild & string>,
	) {
		this.inner = new HasManyRelationQuery(
			parent,
			related,
			{
				type: 'hasMany',
				name: relation.name,
				localKey: relation.localKey,
				foreignKey: relation.foreignKey,
			},
			1,
		);
	}

	snapshot(): HasOneRelationQuery<TParent, ParentKey, TChild, ChildKey> {
		const copy = new HasOneRelationQuery(
			snapshotHost(this.parent),
			this.related,
			snapshotQueryPlan(this.relation),
		);

		copy.inner = this.inner.snapshot();

		return copy;
	}

	private terminal<V, A>(
		work: (plan: HasOneRelationQuery<TParent, ParentKey, TChild, ChildKey>, input: A) => Promise<V>,
		input: A,
	): Promise<V> {
		const binding = relationBinding(this.parent);

		let plan: HasOneRelationQuery<TParent, ParentKey, TChild, ChildKey>;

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
		this.inner.where(where);

		return this;
	}

	orderBy(orderBy: QueryOptions<TChild>['orderBy']): this {
		this.inner.orderBy(orderBy);

		return this;
	}

	latestOfMany(column?: keyof TChild & string): this {
		return this.oneOfMany(column, 'desc');
	}
	oldestOfMany(column?: keyof TChild & string): this {
		return this.oneOfMany(column, 'asc');
	}
	private oneOfMany(column: (keyof TChild & string) | undefined, direction: 'desc' | 'asc'): this {
		const primary = this.related.binding.table.primaryKey;

		const key = { column: primary, direction };

		return this.orderBy(
			column !== undefined && column !== primary ? [{ column, direction }, key] : [key],
		);
	}

	applyEagerLoad(query: TableQuery<TParent, ParentKey>, alias: string): void {
		this.inner.snapshot().applyEagerLoad(query, alias);
	}

	hydrateEager(row: Record<string, unknown>, alias: string): unknown {
		const hydrated = this.inner.hydrateEager(row, alias);

		return hydrated[0];
	}

	toExistsClause(parentTable: string): ExistsClause {
		return this.inner.toExistsClause(parentTable);
	}

	get(): Promise<RelatedRecord | null> {
		return this.terminal(async (plan, _input) => {
			return plan.inner.first();
		}, {});
	}

	first(): Promise<RelatedRecord | null> {
		return this.terminal(async (plan, _input) => {
			return plan.get();
		}, {});
	}

	count(): Promise<number> {
		return this.terminal(async (plan, _input) => {
			return plan.inner.count();
		}, {});
	}

	async pluck(column: string): Promise<unknown[]>;
	async pluck(column: string, keyBy: string): Promise<Map<unknown, unknown>>;
	pluck(column: string, keyBy?: string): Promise<unknown[] | Map<unknown, unknown>> {
		return this.terminal(
			async (plan, _input) => {
				return _input.keyBy === undefined
					? plan.inner.pluck(_input.column)
					: plan.inner.pluck(_input.column, _input.keyBy);
			},
			{ column, keyBy },
		);
	}

	value(column: string): Promise<unknown> {
		return this.terminal(
			async (plan, _input) => {
				return plan.inner.value(_input.column);
			},
			{ column },
		);
	}

	// biome-ignore lint/suspicious/noThenProperty: relation queries are thenable (`await user.applications()`).
	then(
		onfulfilled?: ((value: RelatedRecord | null) => unknown) | null,
		onrejected?: ((reason: unknown) => unknown) | null,
	): Promise<unknown> {
		return thenGet(() => this.get(), onfulfilled, onrejected);
	}

	create(attributes: Record<string, unknown> = {}): Promise<RelatedRecord> {
		return this.terminal(
			async (plan, _input) => {
				return plan.inner.create(_input.attributes);
			},
			{ attributes },
		);
	}

	save(related: Model<TChild, ChildKey> | Record<string, unknown>): Promise<RelatedRecord> {
		return this.terminal(
			async (plan, _input) => {
				return plan.inner.save(_input.related);
			},
			{ related },
		);
	}
}

export { HasOneRelationQuery };
