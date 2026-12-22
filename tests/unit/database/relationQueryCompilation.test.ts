import { describe, expect, test } from 'bun:test';

import { defineModel } from '@getstrata/core/database/definitions';
import { belongsToMany, hasManyThrough } from '@getstrata/core/database/relationships';
import { defineTable } from '@getstrata/core/database/table';

import type { DatabaseConnection } from '../../../src/core/database/connectionContracts';
import { getModelBinding, Model } from '../../../src/core/database/model';
import { buildLimitedHasManyQuery } from '../../../src/core/database/querySelect';
import { postgresDialect } from '../../../src/core/database/sqlDialects';
import { TableQuery } from '../../../src/core/database/tableQuery';
import { withBoundDatabase, withTables } from '../../helpers/boundTableHarness';
import { UNOPENED_POSTGRES } from '../../helpers/isolatedPostgres';

type Parent = { id: number };

type Far = {
	id: number;
	bridge_id: number;
	tenant_id: number;
	name: string;
	deleted_at: Date | null;
};

type Pivot = { parent_id: number; far_id: number };

const table = defineTable<Far, 'id'>({
	name: 'far_rows',
	primaryKey: 'id',
	columns: ['id', 'bridge_id', 'tenant_id', 'name', 'deleted_at'],
	softDeletes: true,
});

const through = hasManyThrough<Parent, Far, 'id', 'parent_id', 'id', 'bridge_id'>({
	name: 'far',
	localKey: 'id',
	throughTable: 'bridges',
	firstKey: 'parent_id',
	secondLocalKey: 'id',
	secondKey: 'bridge_id',
	throughParentKey: 'source_parent',
});

const pivot = belongsToMany<Parent, Far, Pivot, 'id', 'id', 'parent_id', 'far_id'>({
	name: 'far',
	pivotTable: 'parent_far',
	parentKey: 'id',
	relatedKey: 'id',
	foreignPivotKey: 'parent_id',
	relatedPivotKey: 'far_id',
});

test('pivot window rejects a declared column that would collide with its owner alias', () => {
	const ownerAlias = '__strata_pivot_parent_id';

	const conflictingTable = defineTable<{ id: number; [ownerAlias]: number }, 'id'>({
		name: 'far_rows',
		primaryKey: 'id',
		columns: ['id', ownerAlias],
	});

	expect(() =>
		buildLimitedHasManyQuery(
			postgresDialect,
			conflictingTable,
			{ limit: 1 },
			{ table: 'parent_far', column: 'parent_id', ownerAlias },
		),
	).toThrow(`Reserved eager relation column: ${ownerAlias}`);
});

class RecordingConnection implements DatabaseConnection {
	readonly calls: Array<{ text: string; params: readonly unknown[] }> = [];
	readonly responses: unknown[][] = [];

	async unsafe<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
		this.calls.push({ text, params: [...params] });

		return (this.responses.shift() ?? []) as T[];
	}
}

test('unbounded through reads preserve real row-number columns and bounded through reads reserve them', async () => {
	const rank = '__strata_eager_row_number';

	const rankedTable = defineTable<{ id: number; bridge_id: number; [rank]: number }, 'id'>({
		name: 'far_rows',
		primaryKey: 'id',
		columns: ['id', 'bridge_id', rank],
	});

	const connection = new RecordingConnection();

	await withTables(connection, [rankedTable, table] as const, async ([ranked, farQuery]) => {
		const row = { id: 20, bridge_id: 30, [rank]: 42 };

		connection.responses.push([{ ...row, source_parent: 2 }]);
		expect((await ranked.loadHasManyThroughForParents([{ id: 2 }], through)).get(2)).toEqual([row]);
		await expect(
			ranked.loadHasManyThroughForParents([{ id: 2 }], through, { limit: 1 }),
		).rejects.toThrow(`Reserved eager relation column: ${rank}`);
		await expect(
			farQuery.loadHasManyThroughForParents(
				[{ id: 2 }],
				{ ...through, throughParentKey: rank },
				{ limit: 1 },
			),
		).rejects.toThrow(`Reserved eager relation column: ${rank}`);
		expect(connection.calls).toHaveLength(1);
	});
});

test('through and bounded pivot group by SQL membership when the model hydrator returns declared fields only', async () => {
	class FarModel extends Model<Far, 'id'> {}

	const names: string[][] = [];

	const definition = defineModel({
		name: 'FarModel',
		table,
		dependencies: [],
		attributes: { timestamps: false },
		hooks: {
			hydrateRow: (row) => {
				names.push(Object.keys(row).sort());

				return {
					id: row.id,
					bridge_id: row.bridge_id,
					tenant_id: row.tenant_id,
					name: row.name.toUpperCase(),
					deleted_at: row.deleted_at,
				};
			},
		},
		construct: (state, binding) => new FarModel(state, binding),
	});

	const connection = new RecordingConnection();

	const row = { id: 20, bridge_id: 30, tenant_id: 7, name: 'visible', deleted_at: null };

	const hydrated = { ...row, name: 'VISIBLE' };

	await withBoundDatabase(
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
				models: [definition],
			},
			connection,
		},
		async (database) => {
			const query = new TableQuery(getModelBinding(database.model(definition).hydrate(row)));

			names.length = 0;
			connection.responses.push([{ ...row, source_parent: 2 }]);
			expect((await query.loadHasManyThroughForParents([{ id: 2 }], through)).get(2)).toEqual([
				hydrated,
			]);

			connection.responses.push(
				[{ parent_id: 2, far_id: 20 }],
				[{ ...row, __strata_pivot_parent_id: 2, __strata_eager_row_number: 1 }],
			);
			expect(
				(
					await database
						.table(table)
						.loadBelongsToManyForParents([{ id: 2 }], pivot, query.limit(1))
				).get(2),
			).toEqual([hydrated]);
			expect(names).toEqual(Array.from({ length: 2 }, () => [...table.columns].sort()));
		},
	);
});

for (const driver of ['pgsql'] as const) {
	describe(`relation SQL compilation with ${driver}`, () => {
		test('through reads preserve parent deduplication, scoped joins, parameter order and aliases', async () => {
			const connection = new RecordingConnection();

			await withTables(connection, [table] as const, async ([farQuery]) => {
				const child: Far = {
					id: 20,
					bridge_id: 30,
					tenant_id: 7,
					name: 'visible',
					deleted_at: null,
				};

				connection.responses.push([{ ...child, source_parent: 2 }]);

				const grouped = await farQuery.loadHasManyThroughForParents(
					[{ id: 2 }, { id: 2 }, { id: 5 }],
					through,
					{
						where: { tenant_id: 7 },
						whereNodes: [{ kind: 'and', where: { name: 'visible' } }],
						joins: [
							{
								type: 'left',
								table: 'labels',
								on: [
									{
										left: { table: 'far_rows', column: 'id' },
										right: { table: 'labels', column: 'far_id' },
									},
								],
							},
						],
					},
				);

				expect(grouped.get(2)).toEqual([child]);
				expect(grouped.get(5)).toEqual([]);
				expect(connection.calls).toHaveLength(1);
				const call = connection.calls[0];

				expect(call?.params).toEqual([2, 5, 7, 'visible']);
				const quote = '"';

				const column = (owner: string, name: string) =>
					`${quote}${owner}${quote}.${quote}${name}${quote}`;

				expect(call?.text).toContain(`${column('bridges', 'parent_id')} AS "source_parent"`);
				expect(call?.text).toContain(`INNER JOIN ${quote}bridges${quote}`);
				expect(call?.text).toContain(`LEFT JOIN ${quote}labels${quote}`);
				expect(call?.text).toContain(`${column('far_rows', 'deleted_at')} IS NULL`);
				expect(call?.text).toContain(`IN ($1, $2)`);
				expect(call?.text).toContain(`${column('far_rows', 'tenant_id')} = $3`);
				expect(call?.text).toContain(`${column('far_rows', 'name')} = $4`);
			});
		});

		test('empty through input and a duplicate through join never execute SQL', async () => {
			const connection = new RecordingConnection();

			await withTables(connection, [table] as const, async ([farQuery]) => {
				expect(await farQuery.loadHasManyThroughForParents([], through)).toEqual(new Map());
				await expect(
					farQuery.loadHasManyThroughForParents([{ id: 2 }], through, {
						joins: [{ type: 'inner', table: 'bridges', on: [] }],
					}),
				).rejects.toThrow('joins the through table twice');
				expect(connection.calls).toHaveLength(0);
			});
		});

		test('pivot reads preserve explicit predicates and protected predicates', async () => {
			const connection = new RecordingConnection();

			await withTables(
				connection,
				[table, table] as const,
				async ([farQuery, related], database) => {
					related.where({ tenant_id: 7 }).protectWhere();
					const scope = database.table(table).where({ name: 'visible' }).getOptions();

					const child: Far = {
						id: 20,
						bridge_id: 30,
						tenant_id: 7,
						name: 'visible',
						deleted_at: null,
					};

					connection.responses.push(
						[
							{ parent_id: 2, far_id: 20 },
							{ parent_id: 5, far_id: 20 },
						],
						[child],
					);

					const grouped = await farQuery.loadBelongsToManyForParents(
						[{ id: 2 }, { id: 5 }, { id: 2 }],
						pivot,
						related,
						scope,
					);

					expect(grouped.get(2)).toEqual([child]);
					expect(grouped.get(5)).toEqual([child]);
					expect(connection.calls[0]).toEqual({
						text: 'SELECT * FROM "parent_far" WHERE "parent_id" IN ($1, $2)',
						params: [2, 5],
					});
					expect(connection.calls[1]?.params).toEqual([20, 7, 'visible']);
					expect(connection.calls[1]?.text).toContain('"far_rows"."name" = $3');
					expect(connection.calls[1]?.text).toContain('"far_rows"."id" IN ($1)');
					expect(connection.calls[1]?.text).toContain('"far_rows"."tenant_id" = $2');
					expect(database.table(table).getOptions().where).toEqual({});

					const count = connection.calls.length;

					expect(await farQuery.loadBelongsToManyForParents([], pivot, related, scope)).toEqual(
						new Map(),
					);
					expect(connection.calls).toHaveLength(count);
					connection.responses.push([]);
					const empty = await farQuery.loadBelongsToManyForParents(
						[{ id: 2 }],
						pivot,
						related,
						scope,
					);

					expect(empty.get(2)).toEqual([]);
					expect(connection.calls).toHaveLength(count + 1);
					expect(connection.calls[count]?.text).not.toContain('far_rows');
				},
			);
		});
	});
}
