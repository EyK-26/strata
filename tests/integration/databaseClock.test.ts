import { expect, test } from 'bun:test';

import { op } from '#core/database/queryExpression';
import { defineTable } from '#core/database/table';

import { withIsolatedBoundDatabase } from '../helpers/isolatedBoundDatabase';

type Row = { id: number; expires_at: Date; written_at: Date };

const table = defineTable<Row, 'id'>({
	name: 'clock_rows',
	primaryKey: 'id',
	columns: ['id', 'expires_at', 'written_at'],
});

test('a written Date and the database clock name the same instants', async () => {
	await withIsolatedBoundDatabase(
		'clock',
		{ definition: { default: 'test' } },
		async (database) => {
			await database.execute({
				text: 'CREATE TABLE clock_rows (id INTEGER PRIMARY KEY, expires_at TIMESTAMPTZ NOT NULL, written_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
				params: [],
			});

			const past = new Date(Date.now() - 60 * 60 * 1000);

			const future = new Date(Date.now() + 60 * 60 * 1000);

			await database.table(table).create({ id: 1, expires_at: past });
			const written = await database.table(table).create({ id: 2, expires_at: future });

			expect(written.expires_at).toEqual(future);
			expect(Math.abs(written.written_at.getTime() - Date.now())).toBeLessThan(5_000);

			const live = await database.execute<{ id: number }>({
				text: 'SELECT id FROM clock_rows WHERE expires_at > NOW()',
				params: [],
			});

			expect(live).toEqual([{ id: 2 }]);
			expect(
				await database
					.table(table)
					.where({ expires_at: op({ gt: new Date() }) })
					.pluck('id'),
			).toEqual([2]);
		},
	);
});
