import { expect, test } from 'bun:test';

import { QueryInputError } from '@getstrata/core/database/errors';
import { defineModel, field, modelTable } from '@getstrata/core/database/model';

import { withBoundDatabase } from '../../helpers/boundTableHarness';
import { UNOPENED_POSTGRES } from '../../helpers/isolatedPostgres';

class Entry extends defineModel({
	table: 'zero_entries',
	fields: { id: field.number(), name: field.string() },
}) {}

const table = modelTable(Entry);

const unopened = { default: 'main', connections: { main: UNOPENED_POSTGRES }, models: [Entry] };

test('zero-row reads validate ids, bounds, lock admission and selected columns', async () => {
	const issued: string[] = [];

	await withBoundDatabase(
		{
			definition: unopened,
			connection: {
				async unsafe(query) {
					issued.push(query);

					return [];
				},
			},
		},
		async (db) => {
			const rows = db.table(table).limit(0);

			const models = db.model(Entry).query().limit(0);

			await expect(rows.findById(null as never)).rejects.toBeInstanceOf(QueryInputError);
			await expect(rows.findByIdOrThrow(Number.NaN)).rejects.toThrow('not an exact number');
			await expect(models.find(Number.MAX_SAFE_INTEGER + 1)).rejects.toBeInstanceOf(
				QueryInputError,
			);
			await expect(models.findOrFail(null as never)).rejects.toBeInstanceOf(QueryInputError);
			await expect(rows.clone().offset(-1).first()).rejects.toThrow('Query offset');
			await expect(rows.clone().lockForUpdate().exists()).rejects.toThrow('explicit transaction');
			await expect(models.value('name;')).rejects.toThrow('Invalid SQL identifier');
			await expect(rows.project([], 1)).rejects.toThrow('at least one column');
			await expect(models.select('missing' as never).first()).rejects.toThrow(
				'Unknown projection column',
			);
			await expect(rows.project(['name'], Number.POSITIVE_INFINITY)).rejects.toThrow('Query limit');
			await expect(
				rows
					.clone()
					.limit(2 ** 60)
					.first(),
			).rejects.toThrow('Query limit');
			await expect(models.limit(-1).exists()).rejects.toThrow('Query limit');
			await expect(rows.project(['name'], 0)).resolves.toEqual([]);
			expect(issued).toEqual([]);
		},
	);
});

test('zero-row terminals still reject after the originating invocation expires', async () => {
	const issued: string[] = [];

	await withBoundDatabase(
		{
			definition: unopened,
			connection: {
				async unsafe(query) {
					issued.push(query);

					return [];
				},
			},
		},
		async (_db, invoke) => {
			const { query, model, projection } = await invoke((db) => {
				const model = db.model(Entry).query().limit(0);

				return { query: db.table(table).limit(0), model, projection: model.select('name') };
			});

			await expect(query.get()).rejects.toThrow();
			await expect(query.first()).rejects.toThrow();
			await expect(query.findById(1)).rejects.toThrow();
			await expect(query.exists()).rejects.toThrow();
			await expect(query.value('name')).rejects.toThrow();
			await expect(model.first()).rejects.toThrow();
			await expect(model.find(1)).rejects.toThrow();
			await expect(projection.first()).rejects.toThrow();
			expect(issued).toEqual([]);
		},
	);
});

test('zero-row iteration validates locks and clauses without executing SQL', async () => {
	const issued: string[] = [];

	await withBoundDatabase(
		{
			definition: unopened,
			connection: {
				async unsafe(query) {
					issued.push(query);

					return [];
				},
			},
		},
		async (db) => {
			const rows = db.table(table).limit(0);

			const locked = rows.clone().lockForUpdate();

			const callback = async () => {
				throw new Error('Empty iteration must not invoke its callback.');
			};

			await expect(locked.lazy().next()).rejects.toThrow('explicit transaction');
			await expect(locked.chunk(1, callback)).rejects.toThrow('explicit transaction');
			await expect(locked.chunkById(1, callback)).rejects.toThrow('explicit transaction');
			await expect(
				rows
					.clone()
					.where({ 'name;': 1 } as never)
					.lazy()
					.next(),
			).rejects.toThrow('Invalid SQL identifier');
			await expect(rows.lazy().next()).resolves.toEqual({ done: true, value: undefined });
			await rows.chunk(1, callback);
			await rows.chunkById(1, callback);
			expect(issued).toEqual([]);
		},
	);
});

test('pagination rejects invalid window bounds before issuing SQL', async () => {
	const issued: string[] = [];

	await withBoundDatabase(
		{
			definition: unopened,
			connection: {
				async unsafe(query) {
					issued.push(query);

					return [];
				},
			},
		},
		async (db) => {
			const rows = db.table(table);

			const page = { page: 2, perPage: 1 };

			await expect(rows.clone().limit(-1).paginate(page)).rejects.toThrow('Query limit');
			await expect(rows.clone().offset(-1).paginate(page)).rejects.toThrow('Query offset');
			await expect(rows.clone().offset(Number.MAX_SAFE_INTEGER).paginate(page)).rejects.toThrow(
				'Page offset',
			);
			await expect(rows.clone().limit(-1).cursorPaginate(page)).rejects.toThrow('Query limit');
			await expect(rows.cursorPaginate({ perPage: Number.MAX_SAFE_INTEGER + 1 })).rejects.toThrow(
				'Cursor page size',
			);
			expect(issued).toEqual([]);
		},
	);
});
