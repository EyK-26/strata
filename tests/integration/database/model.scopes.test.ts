import { describe, expect, test } from 'bun:test';

import { defineModel, field } from '#core/database/model';
import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

type Row = { id: number; active: number; label: string };

const table = defineTable<Row, 'id'>({
	name: 'scope_rows',
	primaryKey: 'id',
	columns: ['id', 'active', 'label'],
});

class Visible extends defineModel({
	table: 'scope_rows',
	fields: {
		id: field.number(),
		active: field.number(),
		label: field.string(),
		deleted_at: field.nullable(field.timestamp()),
	},
	softDeletes: true,
}) {}

async function fixture(work: (database: DatabaseSession) => Promise<void>) {
	await withIsolatedBoundDatabase(
		'b1_scopes',
		{
			definition: {
				default: 'main',

				models: [Visible],
			},
		},
		async (database) => {
			await database.execute({
				text: 'CREATE TABLE scope_rows (id SERIAL PRIMARY KEY, active INTEGER, label TEXT, deleted_at TIMESTAMPTZ)',
				params: [],
			});
			await database.execute({
				text: "INSERT INTO scope_rows VALUES (1, 1, 'a', NULL), (2, 0, 'hidden', now()), (3, 1, 'b', NULL), (4, 0, 'hidden', now())",
				params: [],
			});
			await work(database);
		},
	);
}

describe('soft-delete filter composition', () => {
	test('repeated column predicates intersect rather than overwrite', () =>
		fixture(async (db) => {
			expect(await db.model(Visible).where({ active: 0 }).get()).toEqual([]);
			expect(await db.table(table).where({ id: 1 }).where({ id: 3 }).get()).toEqual([]);
		}));
	test('top-level and callback OR predicates cannot escape the soft-delete filter', () =>
		fixture(async (db) => {
			const model = db.model(Visible);

			expect(
				(await model.query().where({ id: 1 }).orWhere({ id: 2 }).get()).map((row) => row.id),
			).toEqual([1]);
			expect(
				(
					await model
						.query()
						.where((builder) => builder.where({ id: 1 }).orWhere({ id: 2 }))
						.get()
				).map((row) => row.id),
			).toEqual([1]);
			expect((await model.query().orWhere({ id: 2 }).get()).map((row) => row.id)).toEqual([]);
		}));
	test('cursor pages and chunks retain the filter across boundaries', () =>
		fixture(async (db) => {
			const model = db.model(Visible);

			const first = await model.cursorPaginate({ perPage: 1 });

			expect(first.data.map((row) => row.id)).toEqual([1]);
			expect(first.meta.has_more).toBe(true);
			expect(
				(await model.cursorPaginate({ perPage: 1, cursor: first.meta.next_cursor })).data.map(
					(row) => row.id,
				),
			).toEqual([3]);
			const ids: number[] = [];

			await model.chunk(1, async (rows) => {
				ids.push(...rows.map((row) => row.id));
			});
			expect(ids).toEqual([1, 3]);
			const early: number[] = [];

			await model.chunk(1, async (rows) => {
				early.push(...rows.map((row) => row.id));

				return false;
			});
			expect(early).toEqual([1]);
		}));
	test('cursor bounds intersect existing key and OR predicates', () =>
		fixture(async (db) => {
			const rawQuery = db.table(table);

			expect(
				(
					await rawQuery
						.clone()
						.where({ id: 1 })
						.orWhere({ id: 3 })
						.cursorPaginate({ perPage: 10, cursor: 3 })
				).data,
			).toEqual([]);
			expect(
				(await rawQuery.clone().where({ id: 1 }).cursorPaginate({ perPage: 10, cursor: 1 })).data,
			).toEqual([]);
		}));
	test('counts, projections and offset pages retain the same filter', () =>
		fixture(async (db) => {
			const model = db.model(Visible);

			expect(await model.query().where({ active: 0 }).count()).toBe(0);
			expect(await model.query().pluck('id')).toEqual([1, 3]);
			expect(
				(await model.query().paginate({ page: 2, perPage: 1 })).data.map((row) => row.id),
			).toEqual([3]);
		}));
	test('predicate objects are snapshotted and callback conditions are grouped', () =>
		fixture(async (db) => {
			const rawQuery = db.table(table);

			const filter = { id: 1 };

			const query = rawQuery.clone().where(filter);

			filter.id = 2;
			expect((await query.get()).map((row) => row.id)).toEqual([1]);
			expect(
				await rawQuery
					.clone()
					.where({ id: 3 })
					.where((builder) => builder.where({ id: 1 }).orWhere({ id: 2 }))
					.get(),
			).toEqual([]);
			expect(
				await rawQuery
					.clone()
					.withOptions({ where: { active: 1 } })
					.protectWhere()
					.orWhere({ id: 2 })
					.get(),
			).toEqual([]);
			expect(
				(
					await rawQuery
						.clone()
						.where(() => {})
						.protectWhere()
						.get()
				).length,
			).toBe(4);
		}));
});
