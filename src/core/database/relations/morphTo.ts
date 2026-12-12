import { getBindingPorts } from '#strata-orm-internal';

import { getRepositoryBinding } from '../baseRepository.ts';
import { qualifyColumn, quoteIdentifier } from '../query.ts';
import { assertDefinedWhere } from '../queryWhere.ts';
import { snapshotQueryPlan } from '../queryPlanSnapshot.ts';
import type { MorphToRelation } from '../relationships.ts';
import type { RepositoryQuery } from '../repositoryQuery.ts';
import type { QueryWhere } from '../types.ts';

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
	snapshotHost,
	thenGet,
} from './shared.ts';

class MorphToRelationQuery<TChild extends object, ChildKey extends keyof TChild & string> {
	readonly kind: RelationKind = 'morphTo';
	private extraWhere: QueryWhere<Record<string, unknown>>[] = [];

	constructor(
		private readonly parent: RelationHost<TChild, ChildKey>,
		private readonly relatedByType: Record<
			string,
			RelatedModelClass<Record<string, unknown>, 'id'>
		>,
		readonly relation: MorphToRelation<TChild, keyof TChild & string, keyof TChild & string>,
	) {}

	snapshot(): MorphToRelationQuery<TChild, ChildKey> {
		const copy = new MorphToRelationQuery(
			snapshotHost(this.parent),
			{ ...this.relatedByType },
			snapshotQueryPlan(this.relation),
		);

		copy.extraWhere = snapshotQueryPlan(this.extraWhere);

		return copy;
	}

	private terminal<V, A>(
		work: (plan: MorphToRelationQuery<TChild, ChildKey>, input: A) => Promise<V>,
		input: A,
	): Promise<V> {
		const binding = getRepositoryBinding(this.parent.getRepository());

		let plan: MorphToRelationQuery<TChild, ChildKey>;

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

	where(where: QueryWhere<Record<string, unknown>>): this {
		assertDefinedWhere(where);
		this.extraWhere.push({ ...where });

		return this;
	}

	applyEagerLoad(query: RepositoryQuery<TChild, ChildKey>, alias: string): void {
		const repositories = new Map(
			Object.entries(this.relatedByType).map(([type, model]) => [type, model.repository()]),
		);

		query.withMorphTo(
			alias,
			this.relation,
			repositories,
			{},
			new Map(
				Object.entries(this.relatedByType).map(([type, model]) => [
					type,
					relatedOptions(model, this.extraWhere),
				]),
			),
		);
	}

	hydrateEager(row: Record<string, unknown>, alias: string, forNestedLoading = false): unknown {
		const value = row[alias];

		// Flat morph-to eager results retain their existing plain-record shape.
		// Explicit nested paths need the concrete model's relation methods instead.
		if (!forNestedLoading || typeof value !== 'object' || value === null) {
			return value;
		}

		const type = row[this.relation.morphTypeKey];

		const related =
			type === undefined || type === null ? undefined : this.relatedByType[String(type)];

		return related ? related.newFromTrustedRecord(value) : value;
	}

	toExistsClause(parentTable: string): ExistsClause {
		const dialect = getRepositoryBinding(this.parent.getRepository()).dialect;

		const params: unknown[] = [];

		const type = this.parent.get(this.relation.morphTypeKey);

		if (type !== undefined && type !== null && !this.relatedByType[String(type)]) {
			return { sql: 'SELECT 1 WHERE 1 = 0', params };
		}

		const branches = Object.entries(this.relatedByType).map(([type, related]) => {
			params.push(type);
			const discriminator = dialect.placeholder(params.length);

			const table = related.repository().getTable();

			const extra = relatedConditions(dialect, related, this.extraWhere, {}, params, [parentTable]);

			return `(${qualifyColumn(dialect, parentTable, this.relation.morphTypeKey)} = ${discriminator} AND EXISTS (SELECT 1 FROM ${quoteIdentifier(dialect, table.name)}${extra.joins} WHERE ${qualifyColumn(dialect, table.name, table.primaryKey)} = ${qualifyColumn(dialect, parentTable, this.relation.morphIdKey)}${extra.sql}))`;
		});

		return {
			sql: `SELECT 1 WHERE ${branches.length > 0 ? branches.join(' OR ') : '1 = 0'}`,
			params,
		};
	}

	get(): Promise<RelatedRecord | null> {
		return this.terminal(async (plan, _input) => {
			const related = plan.relatedForCurrentType();

			const query = plan.relatedQuery();

			if (!query) {
				return null;
			}

			const row = await query.first();

			return row ? (related?.newFromRecord(row) ?? null) : null;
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
				return plan.relatedQuery()?.value(_input.column) ?? null;
			},
			{ column },
		);
	}

	private relatedForCurrentType(): RelatedModelClass<Record<string, unknown>, 'id'> | undefined {
		const type = String(this.parent.get(this.relation.morphTypeKey) ?? '');

		return this.relatedByType[type];
	}

	private relatedQuery(): RepositoryQuery<Record<string, unknown>, 'id'> | null {
		const id = this.parent.get(this.relation.morphIdKey);

		const related = this.relatedForCurrentType();

		if (!related || id === null || id === undefined) {
			return null;
		}

		const table = related.repository().getTable();

		return relatedRead(
			related,
			getRepositoryBinding(this.parent.getRepository()).session,
			asWhere<Record<string, unknown>>({ [table.primaryKey]: id }),
			this.extraWhere,
		);
	}

	// biome-ignore lint/suspicious/noThenProperty: relation queries are thenable (`await user.applications()`).
	then(
		onfulfilled?: ((value: RelatedRecord | null) => unknown) | null,
		onrejected?: ((reason: unknown) => unknown) | null,
	): Promise<unknown> {
		return thenGet(() => this.get(), onfulfilled, onrejected);
	}
}

export { MorphToRelationQuery };
