import { expect } from 'bun:test';

import { op } from '@getstrata/core/database/model';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { buildLimitedHasManyQuery } from '../../src/core/database/querySelect';
import { buildWhereClause } from '../../src/core/database/queryWhere';
import {
	buildHasManyThroughQuery,
	buildPivotLookupQuery,
} from '../../src/core/database/relationQueries';
import { postgresDialect } from '../../src/core/database/sqlDialects';
import { defineTable } from '../../src/core/database/table';
import type { DatabaseScalar } from '../../src/core/database/types';
import { postgresAdminTest } from '../helpers/infrastructure';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

const dialect = postgresDialect;

async function withSql(work: (sql: SQL) => Promise<void>): Promise<void> {
	await withIsolatedPostgres(async (database) => {
		const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await work(sql);
		} finally {
			await sql.close();
		}
	}, 'large_membership');
}

function inflate(values: readonly DatabaseScalar[]): DatabaseScalar[] {
	return [...values, ...Array(65536 - values.length).fill(values.at(-1))];
}

// A null member follows the scalar null rule on the small and the large path alike: `in`
// also matches IS NULL rows, and `notIn` also excludes them. Without a null member,
// `notIn` keeps SQL's rule that a NULL row is never "not in" a list.
postgresAdminTest(
	'membership retains Bun PostgreSQL scalar semantics and the documented null rule',
	async () => {
		await withSql(async (sql) => {
			await sql.unsafe("CREATE TYPE mood AS ENUM ('first', 'second')");
			await sql.unsafe(
				'CREATE TABLE sample (id INTEGER, text_value TEXT, number_value NUMERIC, ' +
					'bool_value BOOLEAN, stamp TIMESTAMP, instant TIMESTAMPTZ, day DATE, ' +
					'uuid_value UUID, state mood)',
			);
			await sql.unsafe("SET TIME ZONE 'America/New_York'");
			const first = new Date('2026-01-02T03:04:05.000Z');

			const second = new Date('2026-02-03T04:05:06.000Z');

			const firstUuid = '00000000-0000-0000-0000-000000000001';

			const secondUuid = '00000000-0000-0000-0000-000000000002';

			const rows: unknown[][] = [
				[1, 'NULL', 1.25, true, first, first, first, firstUuid, 'first'],
				[2, 'quote"slash\\,{}', 2, false, second, second, second, secondUuid, 'second'],
				[3, null, null, null, null, null, null, null, null],
			];

			for (const row of rows) {
				await sql.unsafe('INSERT INTO sample VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)', row);
			}

			const read = async (column: string, values: readonly DatabaseScalar[], negated: boolean) => {
				const { clause, params } = buildWhereClause(dialect, 'sample', {
					[column]: negated ? op({ notIn: values }) : op({ in: values }),
				});

				const found: Array<{ id: number }> = await sql.unsafe(
					`SELECT id FROM sample${clause} ORDER BY id`,
					params,
				);

				return found.map(({ id }) => id);
			};

			const cases: Array<{
				column: string;
				values: DatabaseScalar[];
				included: number[];
				excluded: number[];
			}> = [
				{
					column: 'text_value',
					values: ['NULL', null, 'quote"slash\\,{}', 'x"); DROP TABLE sample; --'],
					included: [1, 2, 3],
					excluded: [],
				},
				{ column: 'text_value', values: ['1', 'true', 'NULL'], included: [1], excluded: [2] },
				{ column: 'number_value', values: [1.25, '2', null], included: [1, 2, 3], excluded: [] },
				{ column: 'number_value', values: [1.25], included: [1], excluded: [2] },
				{ column: 'bool_value', values: [true, 'false', null], included: [1, 2, 3], excluded: [] },
				{ column: 'stamp', values: [first], included: [1], excluded: [2] },
				{ column: 'instant', values: [first], included: [1], excluded: [2] },
				{ column: 'day', values: [first], included: [1], excluded: [2] },
				{ column: 'uuid_value', values: [firstUuid, null], included: [1, 3], excluded: [2] },
				{ column: 'state', values: ['first', null], included: [1, 3], excluded: [2] },
				{ column: 'number_value', values: [null], included: [3], excluded: [1, 2] },
				{ column: 'number_value', values: [2], included: [2], excluded: [1] },
			];

			for (const { column, values, included, excluded } of cases) {
				for (const expanded of [values, inflate(values)]) {
					expect(await read(column, expanded, false), column).toEqual(included);
					expect(await read(column, expanded, true), column).toEqual(excluded);
				}
			}

			expect(await read('text_value', [], false)).toEqual([]);
			expect(await read('text_value', [], true)).toEqual([1, 2, 3]);
		});
	},
	30000,
);

postgresAdminTest(
	'large eager keys retain per-parent ordering, limit and offset',
	async () => {
		await withSql(async (sql) => {
			await sql.unsafe('CREATE TABLE bridges (id INTEGER PRIMARY KEY, parent_id INTEGER)');
			await sql.unsafe(
				'CREATE TABLE items (id INTEGER PRIMARY KEY, bridge_id INTEGER, ' +
					'parent_id INTEGER, position INTEGER)',
			);
			await sql.unsafe('INSERT INTO bridges VALUES (11, 1), (22, 2)');
			await sql.unsafe(
				'INSERT INTO items VALUES (1, 11, 1, 10), (2, 11, 1, 20), ' +
					'(3, 22, 2, 10), (4, 22, 2, 20)',
			);
			const table = defineTable<
				{
					id: number;
					bridge_id: number;
					parent_id: number;
					position: number;
				},
				'id'
			>({
				name: 'items',
				primaryKey: 'id',
				columns: ['id', 'bridge_id', 'parent_id', 'position'],
			});

			const relation = {
				throughTable: 'bridges',
				firstKey: 'parent_id',
				secondLocalKey: 'id',
				secondKey: 'bridge_id',
			};

			const ids = Array.from({ length: 65536 }, (_, index) => index + 1);

			for (const parentIds of [[1, 2], ids]) {
				const pivot = buildPivotLookupQuery(
					dialect,
					{ pivotTable: 'bridges', foreignPivotKey: 'parent_id' },
					parentIds,
				);

				const bridges: Array<{ id: number }> = await sql.unsafe(pivot.text, [...pivot.params]);

				expect(bridges.map(({ id }) => id).sort((a, b) => a - b)).toEqual([11, 22]);
				for (const limited of [false, true]) {
					const options = {
						where: { position: op({ gt: 0 }) },
						orderBy: { position: 'desc' as const },
						...(limited ? { limit: 1, offset: 1 } : {}),
					};

					const query = buildHasManyThroughQuery(dialect, table, relation, parentIds, options);

					expect(query.params.length).toBeLessThan(10);
					const found: Array<{ id: number }> = await sql.unsafe(query.text, query.params);

					expect(found.map(({ id }) => id).sort((a, b) => a - b)).toEqual(
						limited ? [1, 3] : [1, 2, 3, 4],
					);
				}

				const direct = buildLimitedHasManyQuery(
					dialect,
					table,
					{
						where: { parent_id: op({ in: parentIds }), position: op({ gt: 0 }) },
						orderBy: { position: 'desc' },
						limit: 1,
						offset: 1,
					},
					{ table: 'items', column: 'parent_id' },
				);

				const found: Array<{ id: number }> = await sql.unsafe(direct.text, direct.params);

				expect(found.map(({ id }) => id).sort((a, b) => a - b)).toEqual([1, 3]);
			}
		});
	},
	30000,
);

postgresAdminTest('multiple large predicates retain later scalar binds', async () => {
	await withSql(async (sql) => {
		const ids = Array.from({ length: 65536 }, (_, index) => index + 1);

		const { clause, params } = buildWhereClause(dialect, 'items', {
			id: op({ in: ids, notIn: inflate([2]), gt: 0 }),
		});

		expect(params).toHaveLength(3);
		const rows: Array<{ id: number }> = await sql.unsafe(
			`SELECT id FROM (VALUES (1), (2), (3)) AS items(id)${clause} ORDER BY id`,
			params,
		);

		expect(rows.map(({ id }) => id)).toEqual([1, 3]);
	});
});
