import { expect, test } from 'bun:test';

import { BaseRepository } from '@getstrata/core/database/baseRepository';
import { defineRepository } from '@getstrata/core/database/definitions';
import { defineTable } from '@getstrata/core/database/table';
import type { QueryOptions, QueryWhere } from '@getstrata/core/database/types';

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
		defineRepository({
			name: 'RejectedScope',
			table,
			dependencies: [],
			hooks: {
				transformQuery(plan: QueryOptions<Row>) {
					transformed = true;

					return { ...plan, where: { tenant_id: 7 } };
				},
			} as never,
			create: (binding) => {
				constructed = true;

				return new BaseRepository(binding);
			},
		}),
	).toThrow('Invalid repository hook.');
	expect(constructed).toBe(false);
	expect(transformed).toBe(false);
});

const definition = defineRepository({
	name: 'ExplicitScope',
	table,
	dependencies: [],
	create: (binding) => new BaseRepository(binding),
});

function selected(repository: BaseRepository<Row, 'id'>, where: QueryWhere<Row> = {}) {
	return repository.query({ tenant_id: 7 }).protectWhere().where(where);
}

test('Postgres explicit predicates constrain reads, aggregates, writes, deletes and restores', () =>
	withIsolatedBoundDatabase(
		'explicit_scope',
		{ definition: { default: 'main', repositories: [definition] } },
		async (database) => {
			await database.execute({
				text: 'CREATE TABLE explicit_scope_rows(id INTEGER PRIMARY KEY,tenant_id INTEGER,qty INTEGER,deleted_at TEXT)',
				params: [],
			});
			const repository = database.repository(definition);

			for (const row of [
				{ id: 1, tenant_id: 7, qty: 10, deleted_at: null },
				{ id: 2, tenant_id: 8, qty: 20, deleted_at: null },
				{ id: 3, tenant_id: 7, qty: 30, deleted_at: null },
				{ id: 4, tenant_id: 8, qty: 40, deleted_at: '2026-01-01' },
			]) {
				await repository.create(row);
			}

			expect(
				(await selected(repository, { id: 1 }).orWhere({ id: 2 }).get()).map((row) => row.id),
			).toEqual([1]);
			expect(await selected(repository).count()).toBe(2);
			expect(await repository.sum('qty', { tenant_id: 7 })).toBe(40);
			expect(await selected(repository, { id: 2 }).update({ qty: 99 })).toBe(0);
			expect(await selected(repository, { id: 1 }).updateReturning({ qty: 11 }, 'id')).toEqual([
				{ id: 1 },
			]);
			expect(await selected(repository, { id: 1 }).orWhere({ id: 2 }).update({ qty: 12 })).toBe(1);
			expect(await selected(repository, { id: 2 }).delete()).toBe(0);
			expect(await selected(repository, { id: 3 }).delete()).toBe(1);
			expect(
				await repository.updateWhere(
					{ deleted_at: null },
					{ where: { id: 4, tenant_id: 7 }, onlyTrashed: true },
				),
			).toBe(0);
			expect(
				await repository.updateWhere(
					{ deleted_at: null },
					{ where: { id: 3, tenant_id: 7 }, onlyTrashed: true },
				),
			).toBe(1);
			expect(
				await repository.findAll({
					withTrashed: true,
					orderBy: { id: 'ASC' },
				}),
			).toEqual([
				{ id: 1, tenant_id: 7, qty: 12, deleted_at: null },
				{ id: 2, tenant_id: 8, qty: 20, deleted_at: null },
				{ id: 3, tenant_id: 7, qty: 30, deleted_at: null },
				{ id: 4, tenant_id: 8, qty: 40, deleted_at: '2026-01-01' },
			]);
		},
	));
