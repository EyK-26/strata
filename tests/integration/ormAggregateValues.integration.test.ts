import { expect, test } from 'bun:test';
import { ok } from 'node:assert/strict';

import { DB, defineModel, field } from '#core/database/model';
import { defineTable } from '#core/database/table';

import { withIsolatedBoundDatabase } from '../helpers/isolatedBoundDatabase';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

type ParentRow = { id: number; label: string };

type EntryRow = {
	id: number;
	parent_id: number;
	quantity: number;
	total: string | null;
	big_value: string;
	label: string;
	recorded_at: Date;
};

const parentTable = defineTable<ParentRow, 'id'>({
	name: 'aggregate_parents',
	primaryKey: 'id',
	columns: ['id', 'label'],
});

const entryTable = defineTable<EntryRow, 'id'>({
	name: 'aggregate_entries',
	primaryKey: 'id',
	columns: ['id', 'parent_id', 'quantity', 'total', 'big_value', 'label', 'recorded_at'],
});

class Entry extends defineModel({
	table: 'aggregate_entries',
	fields: {
		id: field.number(),
		parent_id: field.number(),
		quantity: field.number(),
		total: field.nullable(field.string()),
		big_value: field.string(),
		label: field.string(),
		recorded_at: field.timestamp(),
	},
}) {
	static $timestamps = false;
}

class Parent extends defineModel({
	table: 'aggregate_parents',
	fields: { id: field.number(), label: field.string() },
}) {
	static $timestamps = false;

	children() {
		return this.hasMany(Entry, 'parent_id');
	}
}

const incompatibleCounts = (['bool', 'boolean', 'date', 'datetime'] as const).map((cast) => {
	return class extends defineModel({
		table: 'aggregate_parents',
		fields: { id: field.number(), label: field.string() },
		name: `AggregateCountCast.${cast}`,
	}) {
		static $timestamps = false;
		static $casts = { label: cast };

		children() {
			return this.hasMany(Entry, 'parent_id');
		}
	};
});

test('PostgreSQL ORM aggregates normalize only counts and retain exact numeric and scalar domains', async () => {
	await withIsolatedBoundDatabase(
		'aggregate_values',
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
				models: [Parent, Entry, ...incompatibleCounts],
			},
		},
		async (database) => {
			await database.execute({
				text: 'CREATE TABLE aggregate_parents(id INTEGER PRIMARY KEY,label TEXT)',
				params: [],
			});
			await database.execute({
				text: `CREATE TABLE aggregate_entries(
					id INTEGER PRIMARY KEY,parent_id INTEGER,quantity INTEGER,total NUMERIC(38,18),
					big_value BIGINT,label TEXT,recorded_at TIMESTAMP)`,
				params: [],
			});
			await database.execute({
				text: "INSERT INTO aggregate_parents VALUES (1,'001'),(2,'other'),(3,'empty')",
				params: [],
			});
			await database.execute({
				text: `INSERT INTO aggregate_entries VALUES
					(1,1,1,0.100000000000000001,9007199254740993,'001','2026-01-01'),
					(2,1,2,0.200000000000000002,9007199254740993,'002','2026-01-02'),
					(3,2,3,NULL,0,'zzz','2026-01-03')`,
				params: [],
			});

			const entries = database.table(entryTable);

			const [raw] = await database.execute<{
				count: unknown;
				average: string;
				big_average: string;
				earliest: Date;
			}>({
				text: 'SELECT COUNT(*) AS count,AVG(quantity)::text AS average,AVG(big_value)::text AS big_average,MIN(recorded_at) AS earliest FROM aggregate_entries',
				params: [],
			});

			ok(raw);
			expect(typeof raw.count).toBe('string');
			expect(await entries.count()).toBe(3);
			expect(await entries.clone().where({ parent_id: 1 }).count()).toBe(2);
			expect(await entries.clone().groupBy('parent_id').count()).toBe(2);
			expect((await entries.clone().groupBy('parent_id').project(['parent_id'])).length).toBe(2);
			const groupedPage = await entries
				.clone()
				.withOptions({ groupBy: 'parent_id' })
				.select(['parent_id'])
				.paginate({ page: 1, perPage: 1 });

			expect(groupedPage.meta.total).toBe(2);
			expect(await entries.sum('quantity')).toBe(6);
			expect(await entries.avg('quantity')).toBe(raw.average);
			expect(await entries.clone().where({ parent_id: 1 }).sum('total')).toBe(
				'0.300000000000000003',
			);
			expect(await entries.clone().where({ parent_id: 1 }).sum('big_value')).toBe(
				'18014398509481986',
			);
			expect(await entries.avg('big_value')).toBe(raw.big_average);
			expect(await entries.min('label')).toBe('001');
			expect(await entries.max('big_value')).toBe('9007199254740993');
			expect(await entries.min('recorded_at')).toEqual(raw.earliest);
			expect((await entries.findById(1))?.total).toBe('0.100000000000000001');
			expect((await entries.findById(1))?.label).toBe('001');
			expect(await entries.clone().where({ parent_id: 99 }).sum('total')).toBe(0);
			expect(await entries.clone().where({ parent_id: 99 }).avg('total')).toBeNull();
			expect(await entries.clone().where({ parent_id: 99 }).min('total')).toBeNull();
			expect(await entries.clone().where({ parent_id: 99 }).max('total')).toBeNull();
			expect(await entries.clone().where({ parent_id: 99 }).count()).toBe(0);

			for (const definition of incompatibleCounts) {
				expect(() =>
					database.model(definition).query().withAvg('children', 'quantity', 'label'),
				).toThrow('Aggregate aliases cannot use model casts');
				expect(() => database.model(definition).query().withCount('children', 'label')).toThrow(
					'withCount aliases must retain their numeric representation.',
				);
			}

			const ParentModel = database.model(Parent);

			const precise = await ParentModel.query()
				.withSum('children', 'total')
				.withAvg('children', 'big_value')
				.withExists('children')
				.findOrFail(1);

			expect(precise.get('children_sum_total')).toBe('0.300000000000000003');
			expect(precise.get('children_avg_big_value')).toBe(
				await entries.clone().where({ parent_id: 1 }).avg('big_value'),
			);
			const rows = await ParentModel.query().orderBy({ column: 'id' }).withCount('children').get();

			expect(rows.map((row) => row.get('children_count'))).toEqual([2, 1, 0]);
			expect(rows.map((row) => row.toObject().children_count)).toEqual([2, 1, 0]);
			expect(rows[0]?.get('label')).toBe('001');
			expect(await ParentModel.count()).toBe(3);
			const BoundEntry = database.model(Entry);

			expect(await BoundEntry.sum('quantity')).toBe(6);
			expect(await BoundEntry.avg('quantity')).toBe(raw.average);
			expect(await BoundEntry.min('label')).toBe('001');
			expect(await BoundEntry.max('big_value')).toBe('9007199254740993');
			expect(await BoundEntry.query().where({ parent_id: 1 }).sum('quantity')).toBe(3);
			await DB.run(database, async () => {
				expect([
					await Entry.sum('quantity'),
					await Entry.avg('quantity'),
					await Entry.min('quantity'),
					await Entry.max('quantity'),
				]).toEqual([6, raw.average, 1, 3]);

				const nothing = Entry.where({ parent_id: 99 });

				expect([
					await nothing.sum('quantity'),
					await nothing.avg('quantity'),
					await nothing.min('quantity'),
					await nothing.max('quantity'),
				]).toEqual([0, null, null, null]);
			});
			const first = await ParentModel.query().withCount('children', 'total').findOrFail(1);

			const count: number = first.get('total');

			expect(count).toBe(2);
			const page = await ParentModel.query()
				.orderBy({ column: 'id' })
				.withCount('children')
				.paginate({ page: 1, perPage: 1 });

			expect(page.meta.total).toBe(3);
			expect(page.data[0]?.get('children_count')).toBe(2);
			const cursor = await ParentModel.query()
				.withCount('children')
				.keysetPaginate({
					perPage: 1,
					orderBy: [{ column: 'id', direction: 'asc' }],
				});

			expect(cursor.data[0]?.get('children_count')).toBe(2);
			const lazy: number[] = [];

			for await (const row of ParentModel.query()
				.orderBy({ column: 'id' })
				.withCount('children')
				.lazy(1)) {
				lazy.push(row.get('children_count'));
			}

			expect(lazy).toEqual([2, 1, 0]);

			const safe = await database
				.table(parentTable)
				.withSubqueryCount('total', 'SELECT 9007199254740991::bigint')
				.first();

			expect(safe?.total).toBe(Number.MAX_SAFE_INTEGER);
			const failure: unknown = await database
				.table(parentTable)
				.withSubqueryCount('total', 'SELECT 9007199254740992::bigint')
				.get()
				.then(
					() => undefined,
					(error: unknown) => error,
				);

			expect(failure).toBeInstanceOf(RangeError);
			expect(failure).toHaveProperty('message', 'Aggregate count exceeds the safe integer range.');
		},
	);
});
