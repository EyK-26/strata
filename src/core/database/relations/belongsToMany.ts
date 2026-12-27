import { getBindingPorts } from '../ormInternal';
import type { Session } from '../ormInternal';
import { qualifyColumn, quoteIdentifier } from '../query.ts';
import { buildInClause } from '../queryMembership.ts';
import { snapshotQueryPlan } from '../queryPlanSnapshot.ts';
import { assertExactParameter } from '../querySql.ts';
import type { BelongsToManyRelation } from '../relationships.ts';
import { TableQuery } from '../tableQuery.ts';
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
	relationBinding,
	relationFilter,
	type RelationHost,
	type RelationKind,
	runtimeColumn,
	snapshotHost,
	thenGet,
} from './shared.ts';

function pivotIdKey(id: unknown): unknown {
	if (id instanceof Date) {
		return id.toISOString();
	}

	if (id instanceof Uint8Array) {
		return Buffer.from(id).toString('hex');
	}

	return typeof id === 'number' || typeof id === 'bigint' ? String(id) : id;
}

/** Pivot keys bind directly, so they meet the same exactness rule as query parameters. */
function exactPivotIds(ids: readonly unknown[]): readonly unknown[] {
	for (const id of ids) {
		assertExactParameter(id, 'Pivot key');
	}

	return ids;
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
		const binding = relationBinding(this.parent);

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
		this.extraWhere.push(relationFilter(where));

		return this;
	}

	orderBy(orderBy: QueryOptions<TRelated>['orderBy']): this {
		this.extraOptions = { ...this.extraOptions, orderBy };

		return this;
	}

	applyEagerLoad(query: TableQuery<TParent, ParentKey>, alias: string): void {
		query.withBelongsToMany(
			alias,
			this.relation,
			new TableQuery(this.related.binding),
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
		const dialect = relationBinding(this.parent).dialect;

		const extra = relatedConditions(
			dialect,
			this.related,
			this.extraWhere,
			this.extraOptions,
			[],
			[parentTable, this.relation.pivotTable],
		);

		const sql = `SELECT 1 FROM ${extra.source} INNER JOIN ${quoteIdentifier(dialect, this.relation.pivotTable)} ON ${qualifyColumn(dialect, this.relation.pivotTable, this.relation.relatedPivotKey)} = ${qualifyColumn(dialect, extra.target.name, this.relation.relatedKey)}${extra.joins} WHERE ${qualifyColumn(dialect, this.relation.pivotTable, this.relation.foreignPivotKey)} = ${qualifyColumn(dialect, parentTable, this.relation.parentKey)}${extra.sql}`;

		return { sql, params: extra.params, target: extra.target };
	}

	private connection(): Session {
		return relationBinding(this.parent).session;
	}

	private atomically<T>(work: (session: Session) => Promise<T>): Promise<T> {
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
			const row = await (await plan.relatedQuery())?.first();

			return row ? plan.related.newFromRecord(row) : null;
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

	private async relatedQuery(): Promise<TableQuery<TRelated, RelatedKey> | null> {
		const filters = this.extraWhere.map((where) => ({ ...where }));

		const options = { ...this.extraOptions };

		const parentId = this.parent.get(this.relation.parentKey);

		if (parentId === null || parentId === undefined) {
			return null;
		}

		const relatedTable = this.related.binding.table.name;

		const query = relatedRead(
			this.related,
			relationBinding(this.parent),
			asWhere<TRelated>({}),
			filters,
			options,
		);

		const dialect = relationBinding(this.parent).dialect;

		const alias =
			relatedTable === 'strata_relation_pivot' ? 'strata_pivot_link' : 'strata_relation_pivot';

		// A semijoin keeps duplicate pivot links from duplicating related records and
		// binds only the parent, regardless of how many links the parent owns.
		return query
			.whereExists(
				`SELECT 1 FROM ${quoteIdentifier(dialect, this.relation.pivotTable)} AS ${quoteIdentifier(dialect, alias)} WHERE ${qualifyColumn(dialect, alias, this.relation.foreignPivotKey)} = ${dialect.placeholder(1)} AND ${qualifyColumn(dialect, alias, this.relation.relatedPivotKey)} = ${qualifyColumn(dialect, relatedTable, this.relation.relatedKey)}`,
				[parentId],
			)
			.protectWhere();
	}

	// biome-ignore lint/suspicious/noThenProperty: relation queries are thenable (`await user.applications()`).
	then(
		onfulfilled?: ((value: RelatedRecord[]) => unknown) | null,
		onrejected?: ((reason: unknown) => unknown) | null,
	): Promise<unknown> {
		return thenGet(() => this.get(), onfulfilled, onrejected);
	}

	private requireParentKey(): void {
		const key = this.parent.get(this.relation.parentKey);

		if (key === null || key === undefined) {
			throw new TypeError('Pivot writes require a parent key.');
		}
	}

	attach(ids: unknown | readonly unknown[]): Promise<void> {
		return this.terminal(
			async (plan, _input) => {
				plan.requireParentKey();
				const list = exactPivotIds(Array.isArray(_input.ids) ? _input.ids : [_input.ids]);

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
				plan.requireParentKey();
				const dialect = relationBinding(plan.parent).dialect;

				const list = exactPivotIds(Array.isArray(_input.ids) ? _input.ids : [_input.ids]);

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

					const params: unknown[] = [parentId];

					const membership = buildInClause(dialect, relatedColumn, list, params);

					const existing = await executeRows<Record<string, unknown>>(
						connection,
						`SELECT ${relatedColumn} FROM ${quoteIdentifier(dialect, plan.relation.pivotTable)} WHERE ${parentColumn} = ${dialect.placeholder(1)} AND ${membership}`,
						params,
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
				plan.requireParentKey();
				const dialect = relationBinding(plan.parent).dialect;

				const parentId = plan.parent.get(plan.relation.parentKey);

				if (_input.ids === undefined) {
					await executeRows(
						plan.connection(),
						`DELETE FROM ${quoteIdentifier(dialect, plan.relation.pivotTable)} WHERE ${quoteIdentifier(dialect, String(plan.relation.foreignPivotKey))} = ${dialect.placeholder(1)}`,
						[parentId],
					);

					return;
				}

				const list = exactPivotIds(Array.isArray(_input.ids) ? _input.ids : [_input.ids]);

				if (list.length === 0) {
					return;
				}

				await plan.deletePivotRows(plan.connection(), list);
			},
			{ ids },
		);
	}

	private async toggleOne(connection: Session, id: unknown): Promise<void> {
		const dialect = relationBinding(this.parent).dialect;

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
		const binding = relationBinding(this.parent);

		const dialect = binding.dialect;

		const parentId = this.parent.get(this.relation.parentKey);

		const { pivotTable, foreignPivotKey, relatedPivotKey } = this.relation;

		const cipher = getBindingPorts(binding).ciphers.get(pivotTable);

		cipher?.refuse(String(foreignPivotKey), 'relate on');
		cipher?.refuse(String(relatedPivotKey), 'relate on');

		// Each row is sealed on its own, so equal values do not share a ciphertext.
		const rows = list.map((id) => ({
			id,
			extra: cipher ? cipher.seal(this.pivotValues) : this.pivotValues,
		}));

		const extraKeys = Object.keys(rows[0]?.extra ?? {});

		const extraColumns = extraKeys.map((key) => `, ${quoteIdentifier(dialect, key)}`).join('');

		const width = 2 + extraKeys.length;

		const batchSize = Math.floor(65535 / width);

		if (batchSize < 1) {
			throw new RangeError('Pivot data exceeds the PostgreSQL parameter limit.');
		}

		for (let offset = 0; offset < rows.length; offset += batchSize) {
			const params: unknown[] = [];

			const tuples = rows.slice(offset, offset + batchSize).map(({ id, extra }) => {
				const values = extraKeys.map((key) => extra[key]);

				for (const value of values) {
					assertExactParameter(value, 'Pivot value');
				}

				const slots = [parentId, id, ...values].map((value) =>
					dialect.placeholder(params.push(value)),
				);

				return `(${slots.join(', ')})`;
			});

			await executeRows(
				connection,
				`INSERT INTO ${quoteIdentifier(dialect, pivotTable)} (${quoteIdentifier(dialect, String(foreignPivotKey))}, ${quoteIdentifier(dialect, String(relatedPivotKey))}${extraColumns}) VALUES ${tuples.join(', ')}`,
				params,
			);
		}
	}

	private async deletePivotRows(connection: Session, list: readonly unknown[]): Promise<void> {
		const dialect = relationBinding(this.parent).dialect;

		const parentId = this.parent.get(this.relation.parentKey);

		const ids = list.filter((id) => id !== null);

		const column = quoteIdentifier(dialect, String(this.relation.relatedPivotKey));

		const params: unknown[] = [parentId];

		const targets: string[] = [];

		if (ids.length > 0) {
			targets.push(buildInClause(dialect, column, ids, params));
		}

		if (ids.length !== list.length) {
			targets.push(`${column} IS NULL`);
		}

		await executeRows(
			connection,
			`DELETE FROM ${quoteIdentifier(dialect, this.relation.pivotTable)} WHERE ${quoteIdentifier(dialect, String(this.relation.foreignPivotKey))} = ${dialect.placeholder(1)} AND (${targets.join(' OR ')})`,
			params,
		);
	}

	syncWithoutDetaching(ids: readonly unknown[]): Promise<void> {
		return this.syncMemberships(ids, false);
	}
	sync(ids: readonly unknown[]): Promise<void> {
		return this.syncMemberships(ids, true);
	}
	private syncMemberships(ids: readonly unknown[], detach: boolean): Promise<void> {
		return this.terminal(
			async (plan, _input) => {
				plan.requireParentKey();
				exactPivotIds(_input.ids);
				await plan.atomically(async (connection) => {
					const dialect = relationBinding(plan.parent).dialect;

					const parentId = plan.parent.get(plan.relation.parentKey);

					const relatedKey = String(plan.relation.relatedPivotKey);

					const relatedColumn = quoteIdentifier(dialect, relatedKey);

					const pivotTable = quoteIdentifier(dialect, plan.relation.pivotTable);

					const parentColumn = quoteIdentifier(dialect, String(plan.relation.foreignPivotKey));

					const existing = await executeRows<Record<string, unknown>>(
						connection,
						`SELECT ${relatedColumn} FROM ${pivotTable} WHERE ${parentColumn} = ${dialect.placeholder(1)}`,
						[parentId],
					);

					const current = existing.map((row) => row[relatedKey]);

					if (canBatchPivotToggle([...current, ..._input.ids])) {
						const desired = new Map<unknown, unknown>(_input.ids.map((id) => [pivotIdKey(id), id]));

						const present = new Set(current.map(pivotIdKey));

						const removed = current.filter((id) => !desired.has(pivotIdKey(id)));

						const added = [...desired.values()].filter((id) => !present.has(pivotIdKey(id)));

						if (detach && removed.length > 0) {
							await plan.deletePivotRows(connection, removed);
						}

						if (added.length > 0) {
							await plan.insertPivotRows(connection, added);
						}

						return;
					}

					// Column coercions and collations decide equality for noncanonical IDs.
					const retained = new Set<unknown>();

					for (const id of _input.ids) {
						const matches = await executeRows<Record<string, unknown>>(
							connection,
							`SELECT ${relatedColumn} FROM ${pivotTable} WHERE ${parentColumn} = ${dialect.placeholder(1)} AND ${relatedColumn} IS NOT DISTINCT FROM ${dialect.placeholder(2)}`,
							[parentId, id],
						);

						if (matches.length === 0) {
							await plan.insertPivotRows(connection, [id]);
						} else {
							for (const row of matches) {
								retained.add(pivotIdKey(row[relatedKey]));
							}
						}
					}

					const removed = current.filter((id) => !retained.has(pivotIdKey(id)));

					if (detach && removed.length > 0) {
						await plan.deletePivotRows(connection, removed);
					}
				});
			},
			{ ids },
		);
	}

	create(attributes: Record<string, unknown> = {}): Promise<RelatedRecord> {
		return this.terminal(
			async (plan, _input) => {
				plan.requireParentKey();

				const written = await plan.atomically(async (connection) => {
					const related = await plan.related.on(connection).create(_input.attributes);

					await plan.insertPivotRows(connection, exactPivotIds([related.id]));

					return related;
				});

				return plan.related.bind(written);
			},
			{ attributes },
		);
	}
}

export { BelongsToManyRelationQuery };
