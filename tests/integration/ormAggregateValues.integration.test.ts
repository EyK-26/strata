import { expect, test } from 'bun:test';
import { ok } from 'node:assert/strict';

import { BaseRepository } from '@getstrata/core/database/baseRepository';
import { defineModel, defineRepository } from '@getstrata/core/database/definitions';
import { PersistenceError } from '@getstrata/core/database/errors';
import { Model } from '@getstrata/core/database/model';
import { defineTable } from '@getstrata/core/database/table';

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

class EntryRepository extends BaseRepository<EntryRow, 'id'> {
	groupedCounts() {
		return this.countGroupedBy('parent_id');
	}
	averageQuantity() {
		return this.averageColumn('quantity');
	}
	projectAverage() {
		return this.averageExpression('AVG("quantity")', 'value');
	}
	numericTotals() {
		return this.pluckNumberValues('SUM("total")', 'value', {
			groupBy: 'parent_id',
			orderBy: { column: 'parent_id', direction: 'ASC' },
		});
	}
}

const entries = defineRepository({
	name: 'aggregate.entries',
	table: entryTable,
	dependencies: [],
	create: (binding) => new EntryRepository(binding),
});

const parents = defineRepository({
	name: 'aggregate.parents',
	table: parentTable,
	dependencies: [],
	create: (binding) => new BaseRepository(binding),
});

class Entry extends Model<EntryRow, 'id'> {}

class Parent extends Model<ParentRow, 'id'> {
	children() {
		return this.hasMany(entryDefinition, 'parent_id');
	}
}

const entryDefinition = defineModel({
	name: 'AggregateEntry',
	repository: entries,
	dependencies: [],
	attributes: { timestamps: false },
	construct: (state, binding) => new Entry(state, binding),
});

const parentDefinition = defineModel({
	name: 'AggregateParent',
	repository: parents,
	dependencies: [],
	attributes: { timestamps: false },
	construct: (state, binding) => new Parent(state, binding),
});

const incompatibleCounts = (['bool', 'boolean', 'date', 'datetime'] as const).map((cast) =>
	defineModel({
		name: `AggregateCountCast.${cast}`,
		repository: parents,
		dependencies: [],
		attributes: { timestamps: false, casts: { label: cast } },
		construct: (state, binding) => new Parent(state, binding),
	}),
);

test('PostgreSQL ORM aggregates normalize only counts and retain exact numeric and scalar domains', async () => {
	await withIsolatedBoundDatabase(
		'aggregate_values',
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
				repositories: [parents, entries],
				models: [parentDefinition, entryDefinition, ...incompatibleCounts],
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

			const repository = database.repository(entries);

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
			expect(await repository.count()).toBe(3);
			expect(await repository.query().where({ parent_id: 1 }).count()).toBe(2);
			expect(await repository.query().groupBy('parent_id').count()).toBe(2);
			expect((await repository.query().groupBy('parent_id').project(['parent_id'])).length).toBe(2);
			const groupedPage = await repository.paginate({
				page: 1,
				perPage: 1,
				groupBy: 'parent_id',
				select: [{ kind: 'column', table: entryTable.name, column: 'parent_id' }],
			});

			expect(groupedPage.meta.total).toBe(2);
			expect(await repository.groupedCounts()).toEqual([
				{ value: 1, count: 2 },
				{ value: 2, count: 1 },
			]);
			expect(await repository.sum('quantity')).toBe(6);
			expect(await repository.avg('quantity')).toBe(raw.average);
			expect(await repository.averageQuantity()).toBe(raw.average);
			expect(await repository.projectAverage()).toBe(raw.average);
			expect(await repository.sum('total', { parent_id: 1 })).toBe('0.300000000000000003');
			expect(await repository.sum('big_value', { parent_id: 1 })).toBe('18014398509481986');
			expect(await repository.avg('big_value')).toBe(raw.big_average);
			expect(await repository.min('label')).toBe('001');
			expect(await repository.max('big_value')).toBe('9007199254740993');
			expect(await repository.min('recorded_at')).toEqual(raw.earliest);
			expect(await repository.numericTotals()).toEqual(['0.300000000000000003']);
			expect(await repository.sumBy('parent_id', 'total')).toEqual([
				{ value: 1, sum: '0.300000000000000003' },
				{ value: 2, sum: null },
			]);
			expect(await repository.query().where({ parent_id: 1 }).sumBy('parent_id', 'total')).toEqual([
				{ value: 1, sum: '0.300000000000000003' },
			]);
			expect((await repository.findById(1))?.total).toBe('0.100000000000000001');
			expect((await repository.findById(1))?.label).toBe('001');
			expect(await repository.sum('total', { parent_id: 99 })).toBe(0);
			expect(await repository.avg('total', { parent_id: 99 })).toBe(0);
			expect(await repository.min('total', { parent_id: 99 })).toBe(0);
			expect(await repository.max('total', { parent_id: 99 })).toBe(0);
			expect(await repository.query().where({ parent_id: 99 }).count()).toBe(0);

			for (const definition of incompatibleCounts) {
				expect(() => database.model(definition).query().withCount('children', 'label')).toThrow(
					'withCount aliases must retain their numeric representation.',
				);
			}

			const ParentModel = database.model(parentDefinition);

			const rows = await ParentModel.query().orderBy({ column: 'id' }).withCount('children').get();

			expect(rows.map((row) => row.get('children_count'))).toEqual([2, 1, 0]);
			expect(rows.map((row) => row.toObject().children_count)).toEqual([2, 1, 0]);
			expect(rows[0]?.get('label')).toBe('001');
			expect(await ParentModel.count()).toBe(3);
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
				.repository(parents)
				.query()
				.withSubqueryCount('total', 'SELECT 9007199254740991::bigint')
				.first();

			expect(safe?.total).toBe(Number.MAX_SAFE_INTEGER);
			const failure: unknown = await database
				.repository(parents)
				.query()
				.withSubqueryCount('total', 'SELECT 9007199254740992::bigint')
				.get()
				.then(
					() => undefined,
					(error: unknown) => error,
				);

			expect(failure).toBeInstanceOf(PersistenceError);

			if (failure instanceof PersistenceError) {
				expect(failure.cause).toBeInstanceOf(RangeError);
			}
		},
	);
});
