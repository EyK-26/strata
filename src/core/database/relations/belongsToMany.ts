import { getBindingPorts } from '#strata-orm-internal';
import type { Session } from '#strata-orm-internal';

import { getRepositoryBinding } from '../baseRepository.ts';
import { qualifyColumn, quoteIdentifier } from '../query.ts';
import { snapshotQueryPlan } from '../queryPlanSnapshot.ts';
import type { BelongsToManyRelation } from '../relationships.ts';
import type { RepositoryQuery } from '../repositoryQuery.ts';
import type { QueryOptions, QueryWhere } from '../types.ts';

import {
	asWhere,
	executeRows,
	type ExistsClause,
	pluckFromQuery,
	relatedConditions,
	type RelatedModelClass,
	relatedOptions,
	relatedRead,
	type RelatedRecord,
	type RelationHost,
	type RelationKind,
	runtimeColumn,
	snapshotHost,
	thenGet,
} from './shared.ts';

function pivotIdKey(id: unknown): unknown {
	return typeof id === 'number' || typeof id === 'bigint' ? String(id) : id;
}

function hasRepeatedId(ids: readonly unknown[]): boolean {
	const seen = new Set<unknown>();

	for (const id of ids) {
		const key = pivotIdKey(id);

		if (seen.has(key)) {
			return true;
		}

		seen.add(key);
	}

	return false;
}

function canBatchPivotToggle(ids: readonly unknown[]): boolean {
	// Without column types/collations, only canonical integer identifiers have
	// predictable equality here. Let database comparisons decide other IDs.
	return ids.every(
		(id) =>
			(typeof id === 'bigint' &&
				id >= BigInt(Number.MIN_SAFE_INTEGER) &&
				id <= BigInt(Number.MAX_SAFE_INTEGER)) ||
			(typeof id === 'number' && Number.isSafeInteger(id)) ||
			(typeof id === 'string' && /^(?:0|-?[1-9]\d*)$/.test(id) && Number.isSafeInteger(Number(id))),
	);
}

class BelongsToManyRelationQuery<
	TParent extends object,
	ParentKey extends keyof TParent & string,
	TRelated extends object,
	RelatedKey extends keyof TRelated & string,
	Pivot extends object,
> {
	readonly kind: RelationKind = 'belongsToMany';
	private extraWhere: QueryWhere<TRelated>[] = [];
	private extraOptions: Omit<QueryOptions<TRelated>, 'where'> = {};
	private pivotValues: Record<string, unknown> = {};

	constructor(
		private readonly parent: RelationHost<TParent, ParentKey>,
		private readonly related: RelatedModelClass<TRelated, RelatedKey>,
		readonly relation: BelongsToManyRelation<
			TParent,
			TRelated,
			Pivot,
			ParentKey,
			RelatedKey,
			keyof Pivot & string,
			keyof Pivot & string
		>,
	) {}

	snapshot(): BelongsToManyRelationQuery<TParent, ParentKey, TRelated, RelatedKey, Pivot> {
		const copy = new BelongsToManyRelationQuery(
			snapshotHost(this.parent),
			this.related,
			snapshotQueryPlan(this.relation),
		);

		copy.extraWhere = snapshotQueryPlan(this.extraWhere);
		copy.extraOptions = snapshotQueryPlan(this.extraOptions);
		copy.pivotValues = snapshotQueryPlan(this.pivotValues);

		return copy;
	}

	private terminal<V, A>(
		work: (
			plan: BelongsToManyRelationQuery<TParent, ParentKey, TRelated, RelatedKey, Pivot>,
			input: A,
		) => Promise<V>,
		input: A,
	): Promise<V> {
		const binding = getRepositoryBinding(this.parent.getRepository());

		let plan: BelongsToManyRelationQuery<TParent, ParentKey, TRelated, RelatedKey, Pivot>;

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

	where(where: QueryWhere<TRelated>): this {
		this.extraWhere.push({ ...where });

		return this;
	}

	orderBy(orderBy: QueryOptions<TRelated>['orderBy']): this {
		this.extraOptions = { ...this.extraOptions, orderBy };

		return this;
	}

	applyEagerLoad(query: RepositoryQuery<TParent, ParentKey>, alias: string): void {
		query.withBelongsToMany(
			alias,
			this.relation,
			this.related.repository(),
			relatedOptions(this.related, this.extraWhere, this.extraOptions),
		);
	}

	withPivotValues(values: Record<string, unknown>): this {
		this.pivotValues = { ...this.pivotValues, ...values };

		return this;
	}

	hydrateEager(row: Record<string, unknown>, alias: string): unknown {
		const value = row[alias] ?? [];

		// The eager loader stores the related rows it loaded under the alias.
		const rows: readonly object[] = Array.isArray(value) ? value : [];

		return rows.map((item) => this.related.newFromTrustedRecord(item));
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
			[parentTable, this.relation.pivotTable],
		);

		const sql = `SELECT 1 FROM ${quoteIdentifier(dialect, relatedTable)} INNER JOIN ${quoteIdentifier(dialect, this.relation.pivotTable)} ON ${qualifyColumn(dialect, this.relation.pivotTable, this.relation.relatedPivotKey)} = ${qualifyColumn(dialect, relatedTable, this.relation.relatedKey)}${extra.joins} WHERE ${qualifyColumn(dialect, this.relation.pivotTable, this.relation.foreignPivotKey)} = ${qualifyColumn(dialect, parentTable, this.relation.parentKey)}${extra.sql}`;

		return { sql, params: extra.params };
	}

	private connection(): Session {
		return getRepositoryBinding(this.parent.getRepository()).session;
	}

	private atomically(work: (session: Session) => Promise<void>): Promise<void> {
		return this.connection().transaction((child) => work(child));
	}

	get(): Promise<RelatedRecord[]> {
		return this.terminal(async (plan, _input) => {
			const query = await plan.relatedQuery();

			const rows = query ? await query.get() : [];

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
			const query = await plan.relatedQuery();

			return query ? query.count() : 0;
		}, {});
	}

	async pluck(column: string): Promise<unknown[]>;
	async pluck(column: string, keyBy: string): Promise<Map<unknown, unknown>>;
	pluck(column: string, keyBy?: string): Promise<unknown[] | Map<unknown, unknown>> {
		return this.terminal(
			async (plan, _input) => {
				return pluckFromQuery(await plan.relatedQuery(), _input.column, _input.keyBy);
			},
			{ column, keyBy },
		);
	}

	value(column: string): Promise<unknown> {
		return this.terminal(
			async (plan, _input) => {
				const query = await plan.relatedQuery();

				return query ? query.value(runtimeColumn<TRelated>(_input.column)) : null;
			},
			{ column },
		);
	}

	private async relatedQuery(): Promise<RepositoryQuery<TRelated, RelatedKey> | null> {
		const filters = this.extraWhere.map((where) => ({ ...where }));

		const options = { ...this.extraOptions };

		const dialect = getRepositoryBinding(this.parent.getRepository()).dialect;

		const parentId = this.parent.get(this.relation.parentKey);

		const pivotRows = await executeRows<Pivot>(
			this.connection(),
			`SELECT * FROM ${quoteIdentifier(dialect, this.relation.pivotTable)} WHERE ${quoteIdentifier(dialect, String(this.relation.foreignPivotKey))} = ${dialect.placeholder(1)}`,
			[parentId],
		);

		if (pivotRows.length === 0) {
			return null;
		}

		const relatedIds = [...new Set(pivotRows.map((row) => row[this.relation.relatedPivotKey]))];

		return relatedRead(
			this.related,
			this.connection(),
			asWhere<TRelated>({ [this.relation.relatedKey]: relatedIds }),
			filters,
			options,
		);
	}

	// biome-ignore lint/suspicious/noThenProperty: relation queries are thenable (`await user.applications()`).
	then(
		onfulfilled?: ((value: RelatedRecord[]) => unknown) | null,
		onrejected?: ((reason: unknown) => unknown) | null,
	): Promise<unknown> {
		return thenGet(() => this.get(), onfulfilled, onrejected);
	}

	attach(ids: unknown | readonly unknown[]): Promise<void> {
		return this.terminal(
			async (plan, _input) => {
				const list = Array.isArray(_input.ids) ? _input.ids : [_input.ids];

				if (list.length === 0) {
					return;
				}

				await plan.atomically((connection) => plan.insertPivotRows(connection, list));
			},
			{ ids },
		);
	}

	toggle(ids: unknown | readonly unknown[]): Promise<void> {
		return this.terminal(
			async (plan, _input) => {
				const dialect = getRepositoryBinding(plan.parent.getRepository()).dialect;

				const list = Array.isArray(_input.ids) ? _input.ids : [_input.ids];

				if (list.length === 0) {
					return;
				}

				await plan.atomically(async (connection) => {
					if (!canBatchPivotToggle(list) || hasRepeatedId(list)) {
						for (const id of list) {
							await plan.toggleOne(connection, id);
						}

						return;
					}

					const parentId = plan.parent.get(plan.relation.parentKey);

					const relatedColumn = quoteIdentifier(dialect, String(plan.relation.relatedPivotKey));

					const parentColumn = quoteIdentifier(dialect, String(plan.relation.foreignPivotKey));

					const placeholders = list.map((_, index) => dialect.placeholder(index + 2));

					const existing = await executeRows<Record<string, unknown>>(
						connection,
						`SELECT ${relatedColumn} FROM ${quoteIdentifier(dialect, plan.relation.pivotTable)} WHERE ${parentColumn} = ${dialect.placeholder(1)} AND ${relatedColumn} IN (${placeholders.join(', ')})`,
						[parentId, ...list],
					);

					const existingIds = new Set(
						existing.map((row) => pivotIdKey(row[String(plan.relation.relatedPivotKey)])),
					);

					const present = list.filter((id) => existingIds.has(pivotIdKey(id)));

					const missing = list.filter((id) => !existingIds.has(pivotIdKey(id)));

					if (present.length > 0) {
						await plan.deletePivotRows(connection, present);
					}

					if (missing.length > 0) {
						await plan.insertPivotRows(connection, missing);
					}
				});
			},
			{ ids },
		);
	}

	detach(ids?: unknown | readonly unknown[]): Promise<void> {
		return this.terminal(
			async (plan, _input) => {
				const dialect = getRepositoryBinding(plan.parent.getRepository()).dialect;

				const parentId = plan.parent.get(plan.relation.parentKey);

				if (_input.ids === undefined) {
					await executeRows(
						plan.connection(),
						`DELETE FROM ${quoteIdentifier(dialect, plan.relation.pivotTable)} WHERE ${quoteIdentifier(dialect, String(plan.relation.foreignPivotKey))} = ${dialect.placeholder(1)}`,
						[parentId],
					);

					return;
				}

				const list = Array.isArray(_input.ids) ? _input.ids : [_input.ids];

				if (list.length === 0) {
					return;
				}

				await plan.deletePivotRows(plan.connection(), list);
			},
			{ ids },
		);
	}

	private async toggleOne(connection: Session, id: unknown): Promise<void> {
		const dialect = getRepositoryBinding(this.parent.getRepository()).dialect;

		const parentId = this.parent.get(this.relation.parentKey);

		const existing = await executeRows(
			connection,
			`SELECT 1 FROM ${quoteIdentifier(dialect, this.relation.pivotTable)} WHERE ${quoteIdentifier(dialect, String(this.relation.foreignPivotKey))} = ${dialect.placeholder(1)} AND ${quoteIdentifier(dialect, String(this.relation.relatedPivotKey))} = ${dialect.placeholder(2)} LIMIT 1`,
			[parentId, id],
		);

		if (existing.length > 0) {
			await this.deletePivotRows(connection, [id]);
		} else {
			await this.insertPivotRows(connection, [id]);
		}
	}

	private async insertPivotRows(connection: Session, list: readonly unknown[]): Promise<void> {
		const dialect = getRepositoryBinding(this.parent.getRepository()).dialect;

		const parentId = this.parent.get(this.relation.parentKey);

		const extraKeys = Object.keys(this.pivotValues);

		const extraColumns =
			extraKeys.length > 0
				? `, ${extraKeys.map((key) => quoteIdentifier(dialect, key)).join(', ')}`
				: '';

		const extraValues = extraKeys.map((key) => this.pivotValues[key]);

		const width = 2 + extraKeys.length;

		const tuples = list.map((_, row) => {
			const slots = Array.from({ length: width }, (__, column) =>
				dialect.placeholder(row * width + column + 1),
			);

			return `(${slots.join(', ')})`;
		});

		const params: unknown[] = [];

		for (const id of list) {
			params.push(parentId, id, ...extraValues);
		}

		await executeRows(
			connection,
			`INSERT INTO ${quoteIdentifier(dialect, this.relation.pivotTable)} (${quoteIdentifier(dialect, String(this.relation.foreignPivotKey))}, ${quoteIdentifier(dialect, String(this.relation.relatedPivotKey))}${extraColumns}) VALUES ${tuples.join(', ')}`,
			params,
		);
	}

	private async deletePivotRows(connection: Session, list: readonly unknown[]): Promise<void> {
		const dialect = getRepositoryBinding(this.parent.getRepository()).dialect;

		const parentId = this.parent.get(this.relation.parentKey);

		const placeholders = list.map((_, index) => dialect.placeholder(index + 2));

		await executeRows(
			connection,
			`DELETE FROM ${quoteIdentifier(dialect, this.relation.pivotTable)} WHERE ${quoteIdentifier(dialect, String(this.relation.foreignPivotKey))} = ${dialect.placeholder(1)} AND ${quoteIdentifier(dialect, String(this.relation.relatedPivotKey))} IN (${placeholders.join(', ')})`,
			[parentId, ...list],
		);
	}

	sync(ids: readonly unknown[]): Promise<void> {
		return this.terminal(
			async (plan, _input) => {
				await plan.detach();

				if (_input.ids.length > 0) {
					await plan.attach(_input.ids);
				}
			},
			{ ids },
		);
	}

	create(attributes: Record<string, unknown> = {}): Promise<RelatedRecord> {
		return this.terminal(
			async (plan, _input) => {
				const related = await plan.related.create(_input.attributes);

				await plan.attach(related.id);

				return related;
			},
			{ attributes },
		);
	}
}

export { BelongsToManyRelationQuery };
