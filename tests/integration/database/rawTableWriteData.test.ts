import { expect, test } from 'bun:test';

import { op } from '@getstrata/core/database/model';
import { defineTable } from '@getstrata/core/database/table';
import { sql } from 'bun';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

type Entry = { id: number; count: number; metadata: object | string | null };

const table = defineTable<Entry, 'id'>({
	name: 'raw_write_entries',
	primaryKey: 'id',
	columns: ['id', 'count', 'metadata'],
});

test('raw table mutations reject query expressions in write data and keep them valid in predicates', async () => {
	const statements: string[] = [];

	await withIsolatedBoundDatabase(
		'raw_write_data',
		{ definition: { default: 'main' }, observe: ({ text }) => statements.push(text) },
		async (db) => {
			await db.execute({
				text: 'CREATE TABLE raw_write_entries(id integer PRIMARY KEY,count integer DEFAULT 0,metadata jsonb)',
				params: [],
			});
			const rows = db.table(table);

			const ordinary = { nested: [{ gt: 1 }] };

			const invalid = { metadata: { nested: [op({ gt: 1 })] } };

			class InvalidMetadata {
				nested = [op({ gt: 1 })];
			}

			await rows.create({ id: 1, metadata: ordinary });
			statements.length = 0;

			for (const write of [
				() => rows.create({ id: 2, ...invalid }),
				() => rows.create({ id: 2, metadata: new InvalidMetadata() }),
				() => rows.create({ id: 2, metadata: sql.json(invalid.metadata) }),
				() =>
					rows.insertMany([
						{ id: 2, metadata: ordinary },
						{ id: 3, ...invalid },
					]),
				() => rows.upsert({ id: 1, ...invalid }, ['id']),
				() => rows.updateById(1, invalid),
				() =>
					rows
						.clone()
						.where({ id: op({ gte: 1 }) })
						.update(invalid),
				() =>
					rows
						.clone()
						.where({ id: op({ gte: 1 }) })
						.updateReturning(invalid, 'id'),
				() => rows.incrementById(1, 'count', 1, invalid),
			]) {
				await expect(write()).rejects.toThrow('Query expressions cannot be used as write values');
				expect(statements).toEqual([]);
			}

			expect(
				await rows
					.clone()
					.where({ id: op({ gte: 1 }) })
					.update({ count: 1 }),
			).toBe(1);
			expect(await rows.get()).toEqual([{ id: 1, count: 1, metadata: ordinary }]);
			expect((await rows.create({ id: 2, metadata: sql.json(ordinary) })).metadata).toEqual(
				ordinary,
			);
		},
	);
});
