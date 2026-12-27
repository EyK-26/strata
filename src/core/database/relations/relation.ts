import { buildPaginationMeta, type Page, paginated } from '../../pagination/index.ts';
import type { Model } from '../model.ts';
import type { ModelQuery } from '../modelQuery.ts';
import { tablePlan } from '../modelQueryPlan.ts';
import { getBindingPorts } from '../ormInternal';
import { capQueryLimit } from '../queryClauses.ts';
import { implicitLoadBlocked } from '../queryDiagnostics';
import { snapshotQueryPlan } from '../queryPlanSnapshot.ts';
import { assertRelatedTable } from '../tablePorts.ts';
import type { TableQuery } from '../tableQuery.ts';
import { paginationOffset } from '../tableReads.ts';
import type { QueryOptions, QueryWhere } from '../types.ts';

import {
	type ExistsClause,
	type RelatedModelClass,
	type RelatedRecord,
	relationBinding,
	relationFilter,
	type RelationHost,
	type RelationKind,
	snapshotHost,
} from './shared.ts';

/** A query of a relation's rows: the related model's own query, held to the owner's rows. */
type RelationModelQuery<R extends object, K extends keyof R & string> = ModelQuery<Model<R, K>>;

/**
 * What every relation shares: the constraints a caller adds, the reads of the related rows, and
 * the detached copy a read or a write runs on. A kind says which rows are related, how they are
 * loaded eagerly, and what it writes.
 */
abstract class Relation<
	TOwner extends object,
	OwnerKey extends keyof TOwner & string,
	TRelated extends object,
	RelatedKey extends keyof TRelated & string,
	TRelation extends { readonly name: string },
	TResult,
> {
	abstract readonly kind: RelationKind;
	protected filters: QueryWhere<TRelated>[] = [];
	protected options: Omit<QueryOptions<TRelated>, 'where'> = {};
	/** The most rows one owner has; a relation to a single record allows one. */
	protected maximum?: number;

	constructor(
		protected readonly parent: RelationHost<TOwner, OwnerKey>,
		readonly relation: TRelation,
	) {}

	/** The related model, or undefined when the owner's row names none. */
	protected abstract model(): RelatedModelClass<TRelated, RelatedKey> | undefined;
	/** Holds `query` to the owner's rows; false when the owner has no key to relate by. */
	protected abstract constrain(query: RelationModelQuery<TRelated, RelatedKey>): boolean;
	abstract applyEagerLoad(query: TableQuery<TOwner, OwnerKey>, alias: string): void;
	abstract hydrateEager(row: Record<string, unknown>, alias: string): unknown;
	abstract toExistsClause(parentTable: string): ExistsClause;
	abstract get(): Promise<TResult>;

	snapshot(): this {
		return Object.assign(Object.create(Object.getPrototypeOf(this)), this, this.detached());
	}

	/** The state a copy does not share with this relation. */
	protected detached(): Record<string, unknown> {
		return {
			parent: snapshotHost(this.parent),
			relation: snapshotQueryPlan(this.relation),
			filters: snapshotQueryPlan(this.filters),
			options: snapshotQueryPlan(this.options),
		};
	}

	where(where: QueryWhere<TRelated>): this {
		this.filters.push(relationFilter(where));

		return this;
	}

	orderBy(orderBy: QueryOptions<TRelated>['orderBy']): this {
		this.options = { ...this.options, orderBy: snapshotQueryPlan(orderBy) };

		return this;
	}

	limit(limit: number): this {
		this.options = { ...this.options, limit };

		return this;
	}

	protected terminal<V, A>(work: (plan: this, input: A) => Promise<V>, input: A): Promise<V> {
		const binding = relationBinding(this.parent);

		let plan: this;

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

	/** The related model's query under this relation's constraints, or null without a key. */
	private scopedQuery(): RelationModelQuery<TRelated, RelatedKey> | null {
		const model = this.model();

		if (!model) {
			return null;
		}

		const query = model.newQuery();

		if (!this.constrain(query)) {
			return null;
		}

		assertRelatedTable(relationBinding(this.parent), model.binding);

		for (const filter of this.filters) {
			query.whereDynamic(filter);
		}

		const { orderBy, limit } = this.options;

		if (orderBy) {
			query.orderBy(orderBy);
		}

		if (this.maximum !== undefined) {
			query.limit(capQueryLimit(limit, this.maximum));
		} else if (limit !== undefined) {
			query.limit(limit);
		}

		// A later orWhere() widens the caller's conditions, never past the relation's.
		tablePlan(query).protectRowPredicate();

		return query;
	}

	/**
	 * The related rows as a model query, with every query method: `whereIn`, `orWhere`, `with`,
	 * `keysetPaginate` and the rest. It holds the owner's key as it is now.
	 */
	query(): RelationModelQuery<TRelated, RelatedKey> {
		getBindingPorts(relationBinding(this.parent)).assertActive();

		const scoped = this.scopedQuery();

		if (scoped) {
			return scoped;
		}

		const model = this.model();

		if (!model) {
			throw new TypeError(`Relation ${this.relation.name} names no related model.`);
		}

		const none = model.newQuery().whereIn(model.binding.table.primaryKey, []);

		tablePlan(none).protectRowPredicate();

		return none;
	}

	/** A read needs no copy of the relation: the query's terminal takes its own before it runs. */
	private read<V>(
		none: V,
		work: (query: RelationModelQuery<TRelated, RelatedKey>) => Promise<V>,
	): Promise<V> {
		const binding = relationBinding(this.parent);

		let query: RelationModelQuery<TRelated, RelatedKey> | null;

		try {
			getBindingPorts(binding).assertActive();
			query = this.scopedQuery();
		} catch (error) {
			return binding.run(() => {
				throw error;
			});
		}

		return query ? work(query) : binding.run(async () => none);
	}

	/** The related models an eager load stored under the alias. */
	protected models(row: Record<string, unknown>, alias: string): RelatedRecord[] {
		const value = row[alias];

		const model = this.model();

		if (!model || !Array.isArray(value)) {
			return [];
		}

		const rows: readonly object[] = value;

		return rows.map((item) => model.newFromTrustedRecord(item));
	}

	protected all(): Promise<RelatedRecord[]> {
		return this.read<RelatedRecord[]>([], (query) => query.get());
	}

	first(): Promise<RelatedRecord | null> {
		return this.read<RelatedRecord | null>(null, (query) => query.first());
	}

	count(): Promise<number> {
		return this.read(0, (query) => query.count());
	}

	exists(): Promise<boolean> {
		return this.read(false, (query) => query.exists());
	}

	async pluck(column: string): Promise<unknown[]>;
	async pluck(column: string, keyBy: string): Promise<Map<unknown, unknown>>;
	pluck(column: string, keyBy?: string): Promise<unknown[] | Map<unknown, unknown>> {
		return this.read<unknown[] | Map<unknown, unknown>>(
			keyBy === undefined ? [] : new Map(),
			(query) => (keyBy === undefined ? query.pluck(column) : query.pluck(column, keyBy)),
		);
	}

	value(column: string): Promise<unknown> {
		return this.read<unknown>(null, (query) => query.value(column));
	}

	paginate(options: { page: number; perPage: number }): Promise<Page<RelatedRecord>> {
		const { page, perPage } = options;

		return this.terminal(async (plan) => {
			// Refuses a bad page whether or not the owner has a key.
			paginationOffset(page, perPage);

			const query = plan.scopedQuery();

			return query
				? query.paginate({ page, perPage })
				: paginated<RelatedRecord>([], buildPaginationMeta({ page, perPage, total: 0 }));
		}, {});
	}

	// biome-ignore lint/suspicious/noThenProperty: relation queries are thenable (`await user.applications()`).
	then(
		onfulfilled?: ((value: TResult) => unknown) | null,
		onrejected?: ((reason: unknown) => unknown) | null,
	): Promise<unknown> {
		const result = implicitLoadBlocked()
			? Promise.reject<TResult>(
					new Error('Implicit relation loading disabled. Use with() or an explicit get().'),
				)
			: this.get();

		return result.then(onfulfilled ?? undefined, onrejected ?? undefined);
	}
}

export type { RelationModelQuery };
export { Relation };
