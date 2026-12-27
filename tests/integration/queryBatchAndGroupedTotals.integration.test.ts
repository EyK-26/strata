import { expect, test } from 'bun:test';

import { defineModel, field, op } from '#core/database/model';
import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';

import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';

type Row = {
	id: number;
	bucket: string;
	label: string;
	deleted_at: Date | null;
	metadata: { tags: string[] } | null;
};

const table = defineTable<Row, 'id'>({
	name: 'batch_contract_rows',
	primaryKey: 'id',
	columns: ['id', 'bucket', 'label', 'deleted_at', 'metadata'],
	softDeletes: true,
});

class Entry extends defineModel({
	table: 'batch_contract_rows',
	fields: {
		id: field.number(),
		bucket: field.string(),
		label: field.string(),
		deleted_at: field.nullable(field.timestamp()),
		metadata: field.nullable(field.json<{ tags: string[] }>()),
	},
	softDeletes: true,
}) {
	static $timestamps = false;

	label() {
		return this.get('label');
	}
}

class OpenEntries extends Entry {
	static $guarded = [];
}

async function fixture(
	work: (database: DatabaseSession, statements: Array<{ text: string }>) => Promise<void>,
) {
	await withIsolatedPostgres(async (database) => {
		const statements: Array<{ text: string }> = [];

		const native = await createNativePersistenceApplication(
			{
				default: 'main',
				connections: { main: isolatedConnection(database) },
				models: [Entry, OpenEntries],
			},
			(statement) => statements.push(statement),
		);

		try {
			await native.run(async (selected) => {
				await selected.execute({
					text: 'CREATE TABLE batch_contract_rows (id INTEGER PRIMARY KEY, bucket TEXT, label TEXT, deleted_at TIMESTAMPTZ, metadata JSONB)',
					params: [],
				});
				await selected.execute({
					text: `INSERT INTO batch_contract_rows VALUES
						(8,'a','eight',NULL),(2,'a','two',NULL),(5,'a','five',NULL),
						(6,'b','six',NULL),(1,'b','one',NULL),(4,'c','four',NULL),
						(7,'d','seven',NULL),(9,'z','deleted',NOW()),(10,'z','ten',NULL)`,
					params: [],
				});
				statements.length = 0;
				await work(selected, statements);
			});
		} finally {
			await native.close();
		}
	}, 'batch_contracts');
}

test('chunk supplies a primary-key order and retains explicit orders, bounds and early stop', () =>
	fixture(async (database) => {
		const rows = database.table(table);

		const ids: number[] = [];

		const query = rows.clone().where({ id: op({ lt: 9 }) });

		const chunked = query.chunk(2, async (batch) => {
			ids.push(...batch.map((row) => row.id));
		});

		query.where({ id: op({ gt: 99 }) });
		await chunked;
		expect(ids).toEqual([1, 2, 4, 5, 6, 7, 8]);
		const bounded: number[] = [];

		await rows
			.clone()
			.where({ id: op({ lt: 9 }) })
			.orderBy({ bucket: 'desc' })
			.offset(1)
			.limit(4)
			.chunk(2, async (batch) => {
				bounded.push(...batch.map((row) => row.id));
			});
		expect(bounded).toEqual([4, 1, 6, 2]);
		let callbacks = 0;

		await rows
			.clone()
			.limit(0)
			.chunk(2, async () => {
				callbacks++;
			});
		expect(callbacks).toBe(0);
		await rows.clone().chunk(2, async () => {
			callbacks++;

			return false;
		});
		expect(callbacks).toBe(1);
	}));

test('chunkById visits model rows once while callbacks delete prior batches', () =>
	fixture(async (database) => {
		const ids: number[] = [];

		await database
			.model(Entry)
			.query()
			.where({ bucket: 'a' })
			.chunkById(1, async (batch) => {
				for (const model of batch) {
					expect(model).toBeInstanceOf(Entry);
					expect(model.label()).toBeTruthy();
					ids.push(model.id);
					await model.delete();
				}
			});
		expect(ids).toEqual([2, 5, 8]);
		expect(await database.table(table).where({ bucket: 'a' }).count()).toBe(0);
		const bounded: number[] = [];

		await database
			.table(table)
			.offset(1)
			.limit(2)
			.chunkById(1, (batch) => {
				bounded.push(...batch.map((row) => row.id));
			});
		expect(bounded).toEqual([4, 6]);
	}));

test('lazy is deferred, captures its query and stops fetching when the consumer breaks', () =>
	fixture(async (database, statements) => {
		const query = database.table(table).limit(5);

		const lazy = query.lazy(2);

		query.where({ id: 99 });
		expect(statements).toHaveLength(0);
		const ids: number[] = [];

		for await (const row of lazy) {
			ids.push(row.id);
			break;
		}

		expect(ids).toEqual([1]);
		expect(statements.filter((statement) => statement.text.startsWith('SELECT'))).toHaveLength(1);
		const models: Entry[] = [];

		for await (const model of database.model(Entry).query().limit(3).lazy(2)) {
			expect(model).toBeInstanceOf(Entry);
			models.push(model);
		}

		expect(models.map((model) => model.id)).toEqual([1, 2, 4]);
		expect(models.map((model) => model.label())).toEqual(['one', 'two', 'four']);
		const direct: number[] = [];

		for await (const row of database.table(table).withOptions({ limit: 2, offset: 1 }).lazy(1)) {
			direct.push(row.id);
		}

		expect(direct).toEqual([2, 4]);
		await expect(database.table(table).lazy(0).next()).rejects.toThrow('Chunk size');
	}));

test('iteration refuses grouped rows and projections without the key before SQL', () =>
	fixture(async (database, statements) => {
		const rows = database.table(table);

		expect(await rows.count()).toBe(8);
		const start = statements.length;

		await expect(rows.clone().offset(-1).lazy(2).next()).rejects.toThrow('non-negative');
		await expect(
			rows
				.clone()
				.groupBy('bucket')
				.chunkById(2, async () => undefined),
		).rejects.toThrow('ungrouped');
		await expect(
			rows
				.clone()
				.select(['bucket'])
				.chunkById(2, async () => undefined),
		).rejects.toThrow('selected primary key');
		expect(statements).toHaveLength(start);

		for (const groupBy of ['bucket', ['bucket']] as const) {
			const grouped = rows
				.clone()
				.withOptions({ groupBy: typeof groupBy === 'string' ? groupBy : [...groupBy] })
				.select(['bucket']);

			await expect(grouped.lazy(8).next()).rejects.toThrow('ungrouped');
			await expect(grouped.chunk(2, async () => undefined)).rejects.toThrow('ungrouped');
		}

		await expect(rows.clone().select(['bucket']).lazy(2).next()).rejects.toThrow(
			'selected primary key',
		);
		expect(statements).toHaveLength(start);

		const ids: number[] = [];

		await rows
			.clone()
			.select(['id'])
			.chunkById(3, async (batch) => {
				ids.push(...batch.map((row) => row.id));
			});
		expect(ids).toEqual([1, 2, 4, 5, 6, 7, 8, 10]);
	}));

test('grouped count and pagination count matching groups with WHERE, HAVING and soft deletes', () =>
	fixture(async (database) => {
		const rows = database.table(table);

		expect(
			await rows
				.clone()
				.where({ id: op({ lt: 9 }) })
				.groupBy('bucket')
				.count(),
		).toBe(4);
		expect(
			await database
				.model(Entry)
				.query()
				.groupBy('bucket')
				.having({ bucket: op({ in: ['a', 'b'] }) })
				.count(),
		).toBe(2);
		const fetchPage = (page: number) =>
			rows
				.clone()
				.withOptions({
					where: { id: op({ lt: 9 }) },
					groupBy: 'bucket',
					having: { bucket: op({ in: ['a', 'b'] }) },
					orderBy: { bucket: 'asc' },
				})
				.select(['bucket'])
				.paginate({ page, perPage: 1 });

		const first = await fetchPage(1);

		const second = await fetchPage(2);

		expect(first.meta.total).toBe(2);
		expect(second.meta.total).toBe(2);
		expect(first.data.map((row) => row.bucket)).toEqual(['a']);
		expect(second.data.map((row) => row.bucket)).toEqual(['b']);
		expect(await rows.clone().groupBy('bucket').having({ bucket: 'missing' }).count()).toBe(0);
		expect(await rows.clone().onlyTrashed().groupBy('bucket').count()).toBe(1);
		await database.execute({
			text: 'CREATE TABLE batch_notes (row_id INTEGER)',
			params: [],
		});
		await database.execute({
			text: 'INSERT INTO batch_notes VALUES (2),(2),(2),(1)',
			params: [],
		});
		expect(
			await rows
				.clone()
				.join('batch_contract_rows.id', 'batch_notes.row_id')
				.groupBy('bucket')
				.count(),
		).toBe(2);
	}));

test('default chunk safely deletes every visible row without skipping shifted batches', () =>
	fixture(async (database) => {
		const visited: number[] = [];

		const rows = database.table(table);

		await rows.clone().chunk(3, async (batch) => {
			const ids = batch.map((row) => row.id);

			visited.push(...ids);
			expect(
				await rows
					.clone()
					.where({ id: op({ in: ids }) })
					.delete(),
			).toBe(ids.length);
		});
		expect(visited).toEqual([1, 2, 4, 5, 6, 7, 8, 10]);
		expect(await rows.count()).toBe(0);
	}));

test('empty operators never reach SQL alongside a valid predicate', () =>
	fixture(async (database, statements) => {
		const rows = database.table(table);

		const where = { bucket: 'a', id: op({} as never) };

		await expect(rows.clone().where(where).count()).rejects.toThrow(TypeError);
		await expect(rows.clone().where(where).update({ label: 'new' })).rejects.toThrow(TypeError);
		await expect(rows.clone().where(where).updateReturning({ label: 'new' }, 'id')).rejects.toThrow(
			TypeError,
		);
		await expect(rows.clone().where(where).delete()).rejects.toThrow(TypeError);
		await expect(database.model(Entry).query().where(where).get()).rejects.toThrow(TypeError);
		await expect(rows.clone().where(where).first()).rejects.toThrow(TypeError);
		expect(statements).toEqual([]);
	}));

test('upsert rejects undeclared input, conflict, and update columns before SQL', () =>
	fixture(async (database, statements) => {
		const rows = database.table(table);

		const values = { id: 11, label: 'next' };

		const invalid = { ...values, misspelled: 'column' };

		await expect(rows.upsert(invalid, ['id'])).rejects.toThrow(
			'Upsert values include undeclared column misspelled',
		);
		await expect(rows.upsert(values, ['misspelled' as never])).rejects.toThrow(
			'conflictColumns includes undeclared column misspelled',
		);
		await expect(rows.upsert(values, ['id'], ['misspelled' as never])).rejects.toThrow(
			'updateColumns includes undeclared column misspelled',
		);
		expect(statements).toEqual([]);
	}));

test('every table and model write rejects undeclared keys before SQL', () =>
	fixture(async (database, statements) => {
		const before = await database.execute({
			text: 'SELECT * FROM batch_contract_rows ORDER BY id',
			params: [],
		});

		statements.length = 0;

		const rows = database.table(table);

		// Each write method with one row of caller input; undeclared keys are merged in.
		const writes: Record<string, (extra: object) => Promise<unknown>> = {
			create: (extra) => rows.create({ id: 30, label: 'new', ...extra }),
			insertMany: (extra) =>
				rows.insertMany([
					{ id: 31, label: 'first' },
					{ id: 32, label: 'second', ...extra },
				]),
			upsert: (extra) => rows.upsert({ id: 2, label: 'next', ...extra }, ['id']),
			updateById: (extra) => rows.updateById(2, { label: 'next', ...extra }),
			updateByIdOrThrow: (extra) => rows.updateByIdOrThrow(2, { label: 'next', ...extra }),
			updateWhere: (extra) =>
				rows
					.clone()
					.where({ id: 2 })
					.update({ label: 'next', ...extra }),
			updateWhereReturning: (extra) =>
				rows
					.clone()
					.where({ id: 2 })
					.updateReturning({ label: 'next', ...extra }, 'id'),
			incrementById: (extra: object) => rows.incrementById(2, 'id', 0, extra),
			decrementById: (extra: object) => rows.decrementById(2, 'id', 0, extra),
		};

		for (const [method, write] of Object.entries(writes)) {
			for (const [key, extra] of [
				['misspelled', { misspelled: 'column' }],
				['Symbol(hidden)', { [Symbol('hidden')]: 'column' }],
			] as const) {
				await expect(
					write(extra).then(
						() => 'resolved',
						(error: unknown) => String(error),
					),
				).resolves.toMatch(
					new RegExp(
						`^TypeError: [A-Za-z]+ values include undeclared column ${key.replace(/[()]/g, '\\$&')} on batch_contract_rows\\.$`,
					),
				);
				expect({ method, key, statements }).toEqual({ method, key, statements: [] });
			}
		}

		// Set-based updates still refuse to rewrite the primary key.
		await expect(
			database
				.table(table)
				.where({ id: 2 })
				.update({ id: 40 } as never),
		).rejects.toThrow('Conditional updates require declared non-primary-key columns.');

		const models = database.model(OpenEntries);

		for (const write of [
			() => models.create({ id: 30, label: 'new', misspelled: 'column' } as never),
			() => models.insertMany([{ id: 30, label: 'new', misspelled: 'column' } as never]),
		]) {
			await expect(write()).rejects.toThrow(
				'values include undeclared column misspelled on batch_contract_rows.',
			);
		}

		expect(statements).toEqual([]);
		expect(
			await database.execute({ text: 'SELECT * FROM batch_contract_rows ORDER BY id', params: [] }),
		).toEqual(before);
	}));

test('chunk, chunkById and lazy visit every row once while the loop updates what it filtered', () =>
	fixture(async (database) => {
		const pending = () => database.table(table).where({ bucket: 'a' });

		const reset = () => database.table(table).where({ bucket: 'seen' }).update({ bucket: 'a' });

		const total = await pending().count();

		const take = async (ids: number[]) => {
			await database
				.table(table)
				.where({ id: op({ in: ids }) })
				.update({ bucket: 'seen' });
		};

		for (const read of [
			(visit: (ids: number[]) => Promise<void>) =>
				pending().chunk(1, (batch) => visit(batch.map((row) => row.id))),
			(visit: (ids: number[]) => Promise<void>) =>
				pending().chunkById(1, (batch) => visit(batch.map((row) => row.id))),
			async (visit: (ids: number[]) => Promise<void>) => {
				for await (const row of pending().lazy(1)) {
					await visit([row.id]);
				}
			},
		]) {
			let visited = 0;

			await read(async (ids) => {
				visited += ids.length;
				await take(ids);
			});
			expect(visited).toBe(total);
			await reset();
		}
	}));

test('lazy seeks through orders with ties, NULLs and mixed directions', () =>
	fixture(async (database) => {
		await database.execute({
			text: 'CREATE TABLE batch_seek (id INTEGER PRIMARY KEY, score INTEGER, at TIMESTAMPTZ NOT NULL)',
			params: [],
		});
		// Microseconds that a JavaScript date cannot hold.
		await database.execute({
			text: `INSERT INTO batch_seek SELECT i, CASE WHEN i % 3 = 0 THEN NULL ELSE i % 3 END, TIMESTAMPTZ '2026-01-01 00:00:00+00' + (i % 4) * INTERVAL '1 microsecond' FROM generate_series(1, 12) i`,
			params: [],
		});
		const seek = defineTable<{ id: number; score: number | null; at: Date }, 'id'>({
			name: 'batch_seek',
			primaryKey: 'id',
			columns: ['id', 'score', 'at'],
		});

		for (const direction of ['asc', 'desc'] as const) {
			for (const nulls of [undefined, 'first', 'last'] as const) {
				const query = database.table(seek).orderBy([
					{ column: 'score', direction, nulls },
					{ column: 'at', direction: 'desc' },
				]);

				const expected = await query
					.clone()
					.orderBy([
						{ column: 'score', direction, nulls },
						{ column: 'at', direction: 'desc' },
						{ column: 'id', direction: 'asc' },
					])
					.get();

				const seen: object[] = [];

				for await (const row of query.lazy(1)) {
					seen.push(row);
				}

				expect([direction, nulls, seen]).toEqual([direction, nulls, expected]);
			}
		}

		// An order by a joined column seeks on that table's values.
		await database.execute({
			text: 'CREATE TABLE batch_rank (seek_id INTEGER, position INTEGER)',
			params: [],
		});
		await database.execute({
			text: 'INSERT INTO batch_rank SELECT i, (13 - i) / 2 FROM generate_series(1, 12) i',
			params: [],
		});
		const ranked: number[] = [];

		for await (const row of database
			.table(seek)
			.join('batch_seek.id', 'batch_rank.seek_id')
			.orderBy({ column: 'batch_rank.position' as 'id' })
			.lazy(1)) {
			ranked.push(row.id);
		}

		expect(ranked).toEqual([12, 10, 11, 8, 9, 6, 7, 4, 5, 2, 3, 1]);
	}));

test('chunked reads follow a key that a JavaScript value cannot hold exactly', () =>
	fixture(async (database) => {
		await database.execute({
			text: 'CREATE TABLE batch_moments (at TIMESTAMPTZ PRIMARY KEY, label INTEGER)',
			params: [],
		});
		await database.execute({
			text: `INSERT INTO batch_moments SELECT TIMESTAMPTZ '2026-01-01 00:00:00+00' + i * INTERVAL '1 microsecond', i FROM generate_series(1, 5) i`,
			params: [],
		});
		const moments = database.table(
			defineTable<{ at: Date; label: number }, 'at'>({
				name: 'batch_moments',
				primaryKey: 'at',
				columns: ['at', 'label'],
			}),
		);

		for (const [query, expected] of [
			[moments.clone(), [1, 2, 3, 4, 5]],
			[moments.clone().orderBy({ at: 'desc' }), [5, 4, 3, 2, 1]],
		] as const) {
			// The limit ends a walk that would repeat a batch.
			const rows = await Array.fromAsync(query.limit(10).lazy(2));

			expect(rows.map((row) => row.label)).toEqual([...expected]);
			expect(Object.keys(rows[0] ?? {})).toEqual(['at', 'label']);
			expect(rows[0]?.at).toBeInstanceOf(Date);
		}
	}));

test('lazy and chunk visit every row of a one-to-many join', () =>
	fixture(async (database) => {
		await database.execute({
			text: 'CREATE TABLE batch_posts (id INTEGER PRIMARY KEY)',
			params: [],
		});
		await database.execute({
			text: 'CREATE TABLE batch_comments (id INTEGER PRIMARY KEY, post_id INTEGER, body TEXT)',
			params: [],
		});
		await database.execute({
			text: 'INSERT INTO batch_posts SELECT generate_series(1, 5)',
			params: [],
		});
		await database.execute({
			text: `INSERT INTO batch_comments SELECT i, (i - 1) % 5 + 1, 'c' || i FROM generate_series(1, 20) i`,
			params: [],
		});
		const posts = defineTable<{ id: number; body?: string }, 'id'>({
			name: 'batch_posts',
			primaryKey: 'id',
			columns: ['id'],
		});

		const joined = () => database.table(posts).join('batch_posts.id', 'batch_comments.post_id');

		const selected = (query: ReturnType<typeof joined>) =>
			query.select([
				{ kind: 'column', table: 'batch_posts', column: 'id' },
				{ kind: 'column', table: 'batch_comments', column: 'body' },
			]);

		const read = async (rows: AsyncIterable<object>) => {
			const bodies: string[] = [];

			for await (const row of rows) {
				bodies.push(String(Reflect.get(row, 'body')));
			}

			return bodies;
		};

		const all = Array.from({ length: 20 }, (_, i) => `c${i + 1}`).sort();

		const order = [{ column: 'id' as const }, { column: 'batch_comments.id' as 'id' }];

		// An order that separates the joined rows is followed to the end, after the key too.
		const ordered = (await selected(joined().orderBy(order)).get()).map((row) =>
			Reflect.get(row, 'body'),
		);

		expect(await read(selected(joined().orderBy(order)).lazy(3))).toEqual(ordered);

		// One that does not still returns every row, in batches that keep tied rows together.
		for (const size of [1, 3, 4]) {
			expect((await read(selected(joined()).lazy(size))).sort()).toEqual(all);
		}

		const batches: number[] = [];

		await selected(joined()).chunk(3, async (rows) => {
			batches.push(rows.length);
		});
		expect(batches).toEqual([4, 4, 4, 4, 4]);
		expect(await read(selected(joined().limit(6).offset(2)).lazy(3))).toHaveLength(6);
	}));

test('chunked reads refuse to order by a JSON column', () =>
	fixture(async (database) => {
		for (const direction of ['asc', 'desc'] as const) {
			await expect(
				database.table(table).orderBy({ metadata: direction }).lazy(2).next(),
			).rejects.toThrow('JSON column');
		}

		await database.execute({
			text: `UPDATE batch_contract_rows SET metadata = to_jsonb(id)`,
			params: [],
		});
		await expect(
			database
				.table(table)
				.orderBy({ metadata: 'asc' })
				.chunk(2, async () => undefined),
		).rejects.toThrow('JSON column');
	}));
