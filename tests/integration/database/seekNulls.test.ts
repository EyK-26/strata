import { expect, test } from 'bun:test';

import { defineTable } from '#core/database/table';
import type { KeysetCursor } from '#core/pagination/index';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

type Row = { id: number; rank: number | null; grade: number | null };

const columns = ['id', 'rank', 'grade'] as const;

// One table as a definition that says nothing about NULLs, one that names the columns without.
const plain = defineTable<Row, 'id'>({ name: 'seek_nulls', primaryKey: 'id', columns });

const declared = defineTable<Row, 'id'>({
	name: 'seek_nulls',
	primaryKey: 'id',
	columns,
	notNull: ['id'],
});

const ROWS =
	'INSERT INTO seek_nulls VALUES (1,2,1),(2,NULL,2),(3,1,NULL),(4,2,NULL),(5,NULL,NULL),(6,1,1),(7,NULL,1),(8,2,1),(9,3,2),(10,NULL,NULL),(11,1,NULL)';

type Direction = 'asc' | 'desc';

const directions: Direction[] = ['asc', 'desc'];

const orders = directions.flatMap((rank) =>
	directions.flatMap((id) => [
		[
			{ column: 'rank' as const, direction: rank },
			{ column: 'id' as const, direction: id },
		],
		[
			{ column: 'rank' as const, direction: rank },
			{ column: 'grade' as const, direction: id },
			{ column: 'id' as const, direction: id },
		],
	]),
);

test('keyset pages and chunks return every row once across NULLs and ties', async () => {
	await withIsolatedBoundDatabase(
		'seeknulls',
		{ definition: { default: 'test' } },
		async (database) => {
			for (const text of [
				'CREATE TABLE seek_nulls (id INTEGER PRIMARY KEY, rank INTEGER, grade INTEGER)',
				ROWS,
			]) {
				await database.execute({ text, params: [] });
			}

			for (const table of [plain, declared]) {
				for (const orderBy of orders) {
					const clause = orderBy.map((item) => `${item.column} ${item.direction}`).join(', ');

					const expected = (
						await database.execute<{ id: number }>({
							text: `SELECT id FROM seek_nulls ORDER BY ${clause}`,
							params: [],
						})
					).map((row) => row.id);

					for (const size of [1, 2, 3]) {
						const paged: number[] = [];

						let cursor: KeysetCursor | undefined;

						do {
							const page = await database
								.table(table)
								.keysetPaginate({ perPage: size, orderBy, cursor });

							paged.push(...page.data.map((row) => row.id));
							cursor = page.meta.next_cursor ?? undefined;
						} while (cursor && paged.length <= expected.length);

						expect({ clause, size, ids: paged }).toEqual({ clause, size, ids: expected });
					}
				}

				for (const direction of directions) {
					for (const nulls of ['first', 'last'] as const) {
						const expected = (
							await database.execute<{ id: number }>({
								text: `SELECT id FROM seek_nulls ORDER BY rank ${direction} NULLS ${nulls}, id`,
								params: [],
							})
						).map((row) => row.id);

						for (const size of [1, 2, 3]) {
							const walked: number[] = [];

							await database
								.table(table)
								.orderBy({ column: 'rank', direction, nulls })
								.chunk(size, async (rows) => {
									walked.push(...rows.map((row) => row.id));

									return walked.length <= expected.length;
								});

							expect({ direction, nulls, size, ids: walked }).toEqual({
								direction,
								nulls,
								size,
								ids: expected,
							});
						}
					}
				}
			}
		},
	);
});
