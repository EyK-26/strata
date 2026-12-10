import { getBindingPorts } from '#strata-orm-internal';

import { getRepositoryBinding } from '../baseRepository.ts';
import { snapshotQueryPlan } from '../queryPlanSnapshot.ts';
import type { MorphOneRelation } from '../relationships.ts';
import type { RepositoryQuery } from '../repositoryQuery.ts';
import type { QueryWhere } from '../types.ts';

import { MorphManyRelationQuery } from './morphMany.ts';
import {
	type ExistsClause,
	type RelatedModelClass,
	type RelatedRecord,
	type RelationHost,
	type RelationKind,
	snapshotHost,
	thenGet,
} from './shared.ts';

class MorphOneRelationQuery<
	TParent extends object,
	ParentKey extends keyof TParent & string,
	TChild extends object,
	ChildKey extends keyof TChild & string,
> {
	readonly kind: RelationKind = 'morphOne';
	private inner: MorphManyRelationQuery<TParent, ParentKey, TChild, ChildKey>;

	constructor(
		private readonly parent: RelationHost<TParent, ParentKey>,
		private readonly related: RelatedModelClass<TChild, ChildKey>,
		readonly relation: MorphOneRelation<
			TParent,
			TChild,
			ParentKey,
			keyof TChild & string,
			keyof TChild & string
		>,
	) {
		this.inner = new MorphManyRelationQuery(parent, related, {
			type: 'morphMany',
			name: relation.name,
			localKey: relation.localKey,
			morphTypeKey: relation.morphTypeKey,
			morphIdKey: relation.morphIdKey,
			morphType: relation.morphType,
		});
	}

	snapshot(): MorphOneRelationQuery<TParent, ParentKey, TChild, ChildKey> {
		const copy = new MorphOneRelationQuery(
			snapshotHost(this.parent),
			this.related,
			snapshotQueryPlan(this.relation),
		);

		copy.inner = this.inner.snapshot();

		return copy;
	}

	private terminal<V, A>(
		work: (
			plan: MorphOneRelationQuery<TParent, ParentKey, TChild, ChildKey>,
			input: A,
		) => Promise<V>,
		input: A,
	): Promise<V> {
		const binding = getRepositoryBinding(this.parent.getRepository());

		let plan: MorphOneRelationQuery<TParent, ParentKey, TChild, ChildKey>;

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

	applyEagerLoad(query: RepositoryQuery<TParent, ParentKey>, alias: string): void {
		this.inner.applyEagerLoad(query, alias);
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
}

export { MorphOneRelationQuery };
