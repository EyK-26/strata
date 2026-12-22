import { expect, test } from 'bun:test';

import { currentSqlDialect } from '@getstrata/core/database/dialect';
import { buildGroupedSumQuery } from '@getstrata/core/database/query';
import { hasMany } from '@getstrata/core/database/relationships';
import { defineTable } from '@getstrata/core/database/table';

import { withTables } from '../../helpers/boundTableHarness';
import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

type Line = {
	id: number;
	tenant_id: number;
	product_id: number | null;
	quantity: number | null;
	deleted_at: string | null;
};

const table = defineTable<Line, 'id'>({
	name: 'lines',
	primaryKey: 'id',
	columns: ['id', 'tenant_id', 'product_id', 'quantity', 'deleted_at'],
	softDeletes: true,
});

const definition = table;

test('grouped sums bind predicates, validate columns and quote identifiers on PostgreSQL', async () => {
	await withTables(
		{
			async unsafe<T>() {
				return [] as T[];
			},
		},
		[definition] as const,
		async ([lines]) => {
			const built = buildGroupedSumQuery(currentSqlDialect(), table, 'product_id', 'quantity', {
				where: { deleted_at: "malicious'; DROP TABLE lines;--" },
			});

			const scoped = lines
				.clone()
				.where({ tenant_id: 1 })
				.protectWhere()
				.where({ product_id: 11 })
				.orWhere({ tenant_id: 2 })
				.getOptions();

			expect(
				buildGroupedSumQuery(currentSqlDialect(), table, 'product_id', 'quantity', scoped).params,
			).toEqual([1, 11, 2]);
			expect(built.params).toEqual(["malicious'; DROP TABLE lines;--"]);
			expect(built.text).not.toContain('DROP TABLE');
			expect(built.text).toContain('SUM(');
			expect(built.text).toContain('GROUP BY');
			expect(() =>
				buildGroupedSumQuery(
					currentSqlDialect(),
					{ ...table, name: 'lines;DROP' },
					'product_id',
					'quantity',
				),
			).toThrow('Invalid SQL identifier');
			expect(built.text).toContain('::text');
			for (const column of ['unknown', 'quantity); DROP TABLE lines;--']) {
				expect(() =>
					buildGroupedSumQuery(
						currentSqlDialect(),
						table,
						JSON.parse(JSON.stringify(column)),
						'quantity',
					),
				).toThrow('declared columns');
			}

			expect(() =>
				buildGroupedSumQuery(currentSqlDialect(), table, 'product_id', JSON.parse('"unknown"')),
			).toThrow('declared columns');
		},
	);
});
test('unsupported aggregate transformations and eager loading reject before SQL', async () => {
	let calls = 0;

	const connection = {
		async unsafe<T>(): Promise<T[]> {
			calls++;

			return [];
		},
	};

	await withTables(connection, [definition] as const, async ([lines]) => {
		await expect(
			lines.clone().withSubqueryCount('total', 'SELECT 1').sumBy('product_id', 'quantity'),
		).rejects.toThrow('do not support');
		for (const options of [
			{ joins: [] },
			{ groupBy: 'product_id' },
			{ having: {} },
			{ orderBy: {} },
			{ limit: 1 },
			{ offset: 0 },
			{ lock: { mode: 'update' } },
		]) {
			await expect(
				lines
					.clone()
					.withOptions(JSON.parse(JSON.stringify(options)))
					.sumBy('product_id', 'quantity'),
			).rejects.toThrow('do not support');
		}

		const relation = hasMany<Line, Line, 'id', 'product_id'>({
			name: 'children',
			localKey: 'id',
			foreignKey: 'product_id',
		});

		await expect(
			lines.clone().withHasMany('children', relation, lines).sumBy('product_id', 'quantity'),
		).rejects.toThrow('eager loading');
		expect(calls).toBe(0);
	});
});
test('grouped sums on PostgreSQL preserve repeated groups, nulls, scope and exact integer text', async () => {
	await withIsolatedBoundDatabase(
		'b1_groupedsum',
		{
			definition: {
				default: 'main',
			},
		},
		async (database) => {
			const lines = database.table(definition);

			const execute = (text: string) => database.execute({ text, params: [] });

			await execute(
				'CREATE TABLE lines (id INTEGER PRIMARY KEY,tenant_id INTEGER,product_id INTEGER,quantity BIGINT,deleted_at TEXT)',
			);
			await execute(
				"INSERT INTO lines VALUES (1,1,11,3,NULL),(2,1,11,4,NULL),(3,2,11,100,NULL),(4,1,11,100,'deleted'),(5,1,12,NULL,NULL),(6,1,NULL,9,NULL),(7,1,13,9007199254740992,NULL),(8,1,13,1,NULL)",
			);

			const rows = await lines.clone().where({ tenant_id: 1 }).sumBy('product_id', 'quantity');

			expect(new Map(rows.map((row) => [row.value, row.sum]))).toEqual(
				new Map([
					[null, '9'],
					[11, '7'],
					[12, null],
					[13, '9007199254740993'],
				]),
			);
			expect(
				await lines
					.clone()
					.where({ tenant_id: 1 })
					.protectWhere()
					.where({ product_id: 11 })
					.orWhere({ tenant_id: 2 })
					.sumBy('product_id', 'quantity'),
			).toEqual([{ value: 11, sum: '7' }]);
			expect(
				await lines
					.clone()
					.where({ tenant_id: 1, product_id: 11 })
					.withTrashed()
					.sumBy('product_id', 'quantity'),
			).toEqual([{ value: 11, sum: '107' }]);
			expect(
				await lines
					.clone()
					.where({ tenant_id: 1, product_id: 11 })
					.onlyTrashed()
					.sumBy('product_id', 'quantity'),
			).toEqual([{ value: 11, sum: '100' }]);
			expect(
				await lines
					.clone()
					.withOptions({ where: { tenant_id: 999 } })
					.sumBy('product_id', 'quantity'),
			).toEqual([]);
			await execute('INSERT INTO lines VALUES (9,1,14,9223372036854775807,NULL),(10,1,14,1,NULL)');
			// SUM over BIGINT is NUMERIC on PostgreSQL: a total past the 64-bit range stays exact.
			expect(await lines.clone().where({ product_id: 14 }).sumBy('product_id', 'quantity')).toEqual(
				[{ value: 14, sum: '9223372036854775808' }],
			);
		},
	);
});
