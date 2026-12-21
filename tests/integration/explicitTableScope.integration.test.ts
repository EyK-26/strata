import { expect, test } from 'bun:test';

import { Model } from '@getstrata/core/database/model';
import type { TableQuery } from '@getstrata/core/database/tableQuery';

class ScopeRecord extends Model<Row, 'id'> {}

import { defineModel } from '@getstrata/core/database/definitions';
import { defineTable } from '@getstrata/core/database/table';
import type { ModelWhere, QueryOptions } from '@getstrata/core/database/types';

import { withIsolatedBoundDatabase } from '../helpers/isolatedBoundDatabase';

type Row = {
	id: number;
	tenant_id: number;
	qty: number;
	deleted_at: string | null;
};

const table = defineTable<Row, 'id'>({
	name: 'explicit_scope_rows',
	primaryKey: 'id',
	columns: ['id', 'tenant_id', 'qty', 'deleted_at'],
	softDeletes: true,
});

test('retired query hooks reject definitions before construction or query execution', () => {
	let constructed = false;

	let transformed = false;

	expect(() =>
		defineModel({
			name: 'RejectedScope',
			table,
			dependencies: [],
			hooks: {
				transformQuery(plan: QueryOptions<Row>) {
					transformed = true;

					return { ...plan, where: { tenant_id: 7 } };
				},
			} as never,
			attributes: {},
			construct: (state, binding) => {
				constructed = true;

				return new ScopeRecord(state, binding);
			},
		}),
	).toThrow('Invalid model hook.');
	expect(constructed).toBe(false);
	expect(transformed).toBe(false);
});

function selected(records: TableQuery<Row, 'id'>, where: ModelWhere<Row> = {}) {
	return records.clone().where({ tenant_id: 7 }).protectWhere().where(where);
}

test('Postgres explicit predicates constrain reads, aggregates, writes, deletes and restores', () =>
	withIsolatedBoundDatabase(
		'explicit_scope',
		{ definition: { default: 'main' } },
		async (database) => {
			await database.execute({
				text: 'CREATE TABLE explicit_scope_rows(id INTEGER PRIMARY KEY,tenant_id INTEGER,qty INTEGER,deleted_at TEXT)',
				params: [],
			});
			const records = database.table(table);

			for (const row of [
				{ id: 1, tenant_id: 7, qty: 10, deleted_at: null },
				{ id: 2, tenant_id: 8, qty: 20, deleted_at: null },
				{ id: 3, tenant_id: 7, qty: 30, deleted_at: null },
				{ id: 4, tenant_id: 8, qty: 40, deleted_at: '2026-01-01' },
			]) {
				await records.create(row);
			}

			expect(
				(await selected(records, { id: 1 }).orWhere({ id: 2 }).get()).map((row) => row.id),
			).toEqual([1]);
			expect(await selected(records).count()).toBe(2);
			expect(await selected(records).sum('qty')).toBe(40);
			expect(await selected(records, { id: 2 }).update({ qty: 99 })).toBe(0);
			expect(await selected(records, { id: 1 }).updateReturning({ qty: 11 }, 'id')).toEqual([
				{ id: 1 },
			]);
			expect(await selected(records, { id: 1 }).orWhere({ id: 2 }).update({ qty: 12 })).toBe(1);
			expect(await selected(records, { id: 2 }).delete()).toBe(0);
			expect(await selected(records, { id: 3 }).delete()).toBe(1);
			expect(
				await records
					.clone()
					.withOptions({ where: { id: 4, tenant_id: 7 }, onlyTrashed: true })
					.update({ deleted_at: null }),
			).toBe(0);
			expect(
				await records
					.clone()
					.withOptions({ where: { id: 3, tenant_id: 7 }, onlyTrashed: true })
					.update({ deleted_at: null }),
			).toBe(1);
			expect(
				await records
					.clone()
					.withOptions({
						withTrashed: true,
						orderBy: { id: 'ASC' },
					})
					.get(),
			).toEqual([
				{ id: 1, tenant_id: 7, qty: 12, deleted_at: null },
				{ id: 2, tenant_id: 8, qty: 20, deleted_at: null },
				{ id: 3, tenant_id: 7, qty: 30, deleted_at: null },
				{ id: 4, tenant_id: 8, qty: 40, deleted_at: '2026-01-01' },
			]);
		},
	));
