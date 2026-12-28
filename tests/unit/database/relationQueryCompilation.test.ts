import { describe, expect, test } from 'bun:test';

import { belongsToMany, hasManyThrough } from '#core/database/relationships';
import { defineTable } from '#core/database/table';

import { buildLimitedHasManyQuery } from '../../../src/core/database/querySelect';
import { withTables } from '../../helpers/boundTableHarness';
import type { DatabaseConnection } from '../../helpers/databaseConnection';

type Parent = { id: number };

const parentTable = defineTable<Parent, 'id'>({
	name: 'parent_rows',
	primaryKey: 'id',
	columns: ['id'],
});

type Far = {
	id: number;
	bridge_id: number;
	workspace_id: number;
	name: string;
	deleted_at: Date | null;
};

type Pivot = { parent_id: number; far_id: number };

const table = defineTable<Far, 'id'>({
	name: 'far_rows',
	primaryKey: 'id',
	columns: ['id', 'bridge_id', 'workspace_id', 'name', 'deleted_at'],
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

	await withTables(
		connection,
		[parentTable, rankedTable, table] as const,
		async ([parents, ranked, farQuery]) => {
			const row = { id: 20, bridge_id: 30, [rank]: 42 };

			connection.responses.push([{ id: 2 }], [{ ...row, source_parent: 2 }]);
			const read = await parents
				.clone()
				.withHasManyThrough('far', through, ranked as unknown as typeof farQuery)
				.get();

			expect(read[0]?.far).toEqual([row]);

			connection.responses.push([{ id: 2 }]);
			await expect(
				parents
					.clone()
					.withHasManyThrough('far', through, ranked as unknown as typeof farQuery, { limit: 1 })
					.get(),
			).rejects.toThrow(`Reserved eager relation column: ${rank}`);
			connection.responses.push([{ id: 2 }]);
			await expect(
				parents
					.clone()
					.withHasManyThrough('far', { ...through, throughParentKey: rank }, farQuery, { limit: 1 })
					.get(),
			).rejects.toThrow(`Reserved eager relation column: ${rank}`);

			expect(connection.calls.filter((call) => call.text.includes('"far_rows"'))).toHaveLength(1);
		},
	);
});

for (const driver of ['pgsql'] as const) {
	describe(`relation SQL compilation with ${driver}`, () => {
		test('through reads preserve parent deduplication, scoped joins, parameter order and aliases', async () => {
			const connection = new RecordingConnection();

			await withTables(connection, [parentTable, table] as const, async ([parents, farQuery]) => {
				const child: Far = {
					id: 20,
					bridge_id: 30,
					workspace_id: 7,
					name: 'visible',
					deleted_at: null,
				};

				connection.responses.push(
					[{ id: 2 }, { id: 2 }, { id: 5 }],
					[{ ...child, source_parent: 2 }],
				);

				const read = await parents
					.clone()
					.withHasManyThrough('far', through, farQuery.where({ workspace_id: 7 }), {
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
					})
					.get();

				expect(read.map((row) => row.far)).toEqual([[child], [child], []]);
				expect(connection.calls).toHaveLength(2);
				const call = connection.calls[1];

				expect(call?.params).toEqual([2, 5, 7, 'visible']);
				const quote = '"';

				const column = (owner: string, name: string) =>
					`${quote}${owner}${quote}.${quote}${name}${quote}`;

				expect(call?.text).toContain(`${column('bridges', 'parent_id')} AS "source_parent"`);
				expect(call?.text).toContain(`INNER JOIN ${quote}bridges${quote}`);
				expect(call?.text).toContain(`LEFT JOIN ${quote}labels${quote}`);
				expect(call?.text).toContain(`${column('far_rows', 'deleted_at')} IS NULL`);
				expect(call?.text).toContain(`IN ($1, $2)`);
				expect(call?.text).toContain(`${column('far_rows', 'workspace_id')} = $3`);
				expect(call?.text).toContain(`${column('far_rows', 'name')} = $4`);
			});
		});

		test('empty through input and a duplicate through join never execute SQL', async () => {
			const connection = new RecordingConnection();

			await withTables(connection, [parentTable, table] as const, async ([parents, farQuery]) => {
				const owners = () => parents.clone();

				expect(await owners().withHasManyThrough('far', through, farQuery).get()).toEqual([]);
				connection.responses.push([{ id: 2 }]);
				await expect(
					owners()
						.withHasManyThrough('far', through, farQuery, {
							joins: [{ type: 'inner', table: 'bridges', on: [] }],
						})
						.get(),
				).rejects.toThrow('joins the through table twice');
				expect(connection.calls.filter((call) => call.text.includes('"far_rows"'))).toHaveLength(0);
			});
		});

		test('pivot reads preserve explicit predicates and protected predicates', async () => {
			const connection = new RecordingConnection();

			await withTables(
				connection,
				[parentTable, table] as const,
				async ([parents, related], database) => {
					related.where({ workspace_id: 7 }).protectWhere();
					const scope = database.table(table).where({ name: 'visible' }).getOptions();

					const load = async (rows: Parent[]) => {
						connection.responses.unshift(rows);

						return (
							await parents.clone().withBelongsToMany('far', pivot, related, scope).get()
						).map((row) => row.far);
					};

					const child: Far = {
						id: 20,
						bridge_id: 30,
						workspace_id: 7,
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

					expect(await load([{ id: 2 }, { id: 5 }, { id: 2 }])).toEqual([
						[child],
						[child],
						[child],
					]);
					expect(connection.calls[1]).toEqual({
						text: 'SELECT * FROM "parent_far" WHERE "parent_id" IN ($1, $2)',
						params: [2, 5],
					});
					expect(connection.calls[2]?.params).toEqual([20, 7, 'visible']);
					expect(connection.calls[2]?.text).toContain('"far_rows"."name" = $3');
					expect(connection.calls[2]?.text).toContain('"far_rows"."id" IN ($1)');
					expect(connection.calls[2]?.text).toContain('"far_rows"."workspace_id" = $2');
					expect(database.table(table).getOptions().where).toEqual({});

					const count = connection.calls.length;

					expect(await load([])).toEqual([]);
					expect(connection.calls).toHaveLength(count + 1);
					connection.responses.push([]);
					expect(await load([{ id: 2 }])).toEqual([[]]);
					expect(connection.calls).toHaveLength(count + 3);
					expect(connection.calls.at(-1)?.text).not.toContain('far_rows');
				},
			);
		});
	});
}
