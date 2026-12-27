import { expect, test } from 'bun:test';

import { defineTable } from '#core/database/table';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

const table = defineTable<{ id: number; stamp: Date }, 'id'>({
	name: 'chunk_seek_rows',
	primaryKey: 'id',
	columns: ['id', 'stamp'],
});

test('a later batch of a chunked read seeks its index without sorting', async () => {
	const statements: { text: string; params: readonly unknown[] }[] = [];

	await withIsolatedBoundDatabase(
		'chunkseek',
		{
			definition: { default: 'test' },
			observe: (statement) => statements.push(statement),
		},
		async (database) => {
			for (const text of [
				'CREATE TABLE chunk_seek_rows (id INTEGER PRIMARY KEY, stamp TIMESTAMPTZ NOT NULL)',
				"INSERT INTO chunk_seek_rows SELECT i, TIMESTAMPTZ '2026-01-01' + i * INTERVAL '1 second' FROM generate_series(1, 20000) i",
				'CREATE INDEX chunk_seek_recent ON chunk_seek_rows (stamp DESC, id)',
				'CREATE INDEX chunk_seek_oldest ON chunk_seek_rows (stamp, id)',
				'ANALYZE chunk_seek_rows',
			]) {
				await database.execute({ text, params: [] });
			}

			for (const query of [
				database.table(table),
				database.table(table).orderBy({ id: 'desc' }),
				database.table(table).orderBy({ stamp: 'desc' }),
				database.table(table).orderBy({ stamp: 'asc' }),
			]) {
				statements.length = 0;
				let batches = 0;

				await query.chunk(100, async () => ++batches < 2);

				const second = statements.filter((item) => item.text.startsWith('SELECT'))[1];

				if (!second) {
					throw new Error('Expected a second batch');
				}

				const plan = await database.execute<Record<string, string>>({
					text: `EXPLAIN ${second.text}`,
					params: [...second.params],
				});

				const lines = plan.map((row) => row['QUERY PLAN']).join('\n');

				expect(lines).toContain('Index Cond');
				expect(lines).not.toContain('Sort');
			}
		},
	);
});
