import { describe, expect, test } from 'bun:test';

import { defineModel, field } from '#core/database/model';
import { buildSelectQuery } from '#core/database/query';
import { defineTable } from '#core/database/table';

import { tablePlan } from '../../../src/core/database/modelQuery';
import { withBoundDatabase } from '../../helpers/boundTableHarness';
import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';
import { UNOPENED_POSTGRES } from '../../helpers/isolatedPostgres';

const table = defineTable<{ id: number; stock: number }, 'id'>({
	name: 'stock',
	primaryKey: 'id',
	columns: ['id', 'stock'],
});

class Stock extends defineModel({
	table: 'stock',
	fields: { id: field.number(), stock: field.number() },
}) {}

const definition = {
	default: 'test',

	models: [Stock],
};

describe('typed row locks', () => {
	test('compiles PostgreSQL locks after ordering/limit and keeps bindings', () =>
		(() => {
			const query = buildSelectQuery(table, {
				where: { id: 7 },
				orderBy: { column: 'id' },
				limit: 1,
				lock: { mode: 'update', of: ['stock'], wait: 'skipLocked' },
			});

			expect(query.text).toEndWith(
				'ORDER BY "stock"."id" ASC LIMIT 1 FOR UPDATE OF "stock" SKIP LOCKED',
			);
			expect(query.params).toEqual([7]);
			expect(buildSelectQuery(table, { lock: { mode: 'share', wait: 'nowait' } }).text).toEndWith(
				' FOR SHARE NOWAIT',
			);
		})());
	test('PostgreSQL lock targets may name joined tables', () =>
		(() => {
			const joins = [
				{
					type: 'inner' as const,
					table: 'warehouse',
					on: [
						{
							left: { table: 'stock', column: 'id' },
							right: { table: 'warehouse', column: 'stock_id' },
						},
					],
				},
			];

			expect(
				buildSelectQuery(table, {
					joins,
					lock: { mode: 'update', of: ['stock', 'warehouse'] },
				}).text,
			).toEndWith(' FOR UPDATE OF "stock", "warehouse"');
			expect(() =>
				buildSelectQuery(table, { joins, lock: { mode: 'update', of: ['other'] } }),
			).toThrow('targets');
		})());
	test('invalid targets, modes, waits and grouped locks fail', () =>
		(() => {
			for (const of of [[], ['missing'], ['stock;DROP TABLE stock']]) {
				expect(() => buildSelectQuery(table, { lock: { mode: 'update', of } })).toThrow('targets');
			}

			expect(() => buildSelectQuery(table, { lock: JSON.parse('{"mode":"bad"}') })).toThrow('mode');
			expect(() =>
				buildSelectQuery(table, {
					lock: JSON.parse('{"mode":"update","wait":"bad"}'),
				}),
			).toThrow('wait');
			expect(() => buildSelectQuery(table, { groupBy: 'id', lock: { mode: 'update' } })).toThrow(
				'aggregate',
			);
		})());
	test('models preserve concrete query results and snapshot lock options', async () =>
		withIsolatedBoundDatabase('b1_rowlocks', { definition }, async (database) => {
			await database.execute({
				text: 'CREATE TABLE stock (id SERIAL PRIMARY KEY, stock INTEGER NOT NULL)',
				params: [],
			});
			const bound = database.model(Stock);

			const of = ['stock'];

			const query = bound.query().lockForUpdate({ of });

			of[0] = 'bad';
			expect(tablePlan(query).getOptions().lock).toEqual({ mode: 'update', of: ['stock'] });
			expect(tablePlan(bound.query().sharedLock()).getOptions().lock?.mode).toBe('share');
			await expect(query.count()).rejects.toThrow('row selection');
			await expect(query.select('id').first()).rejects.toThrow('explicit transaction');
		}));
	test('a transaction session executes a locking read against PostgreSQL', async () =>
		withIsolatedBoundDatabase('b1_rowlocks', { definition }, async (database) => {
			await database.execute({
				text: 'CREATE TABLE stock (id SERIAL PRIMARY KEY, stock INTEGER NOT NULL)',
				params: [],
			});
			await database.execute({ text: 'INSERT INTO stock VALUES (1, 5), (2, 6)', params: [] });
			await database.transaction(async (transaction) => {
				const rows = await transaction
					.model(Stock)
					.query()
					.lockForUpdate({ of: ['stock'] })
					.orderBy({ column: 'id' })
					.get();

				expect(rows.map((row) => row.get('stock'))).toEqual([5, 6]);
			});
		}));
	test('unlocked queries do not acquire a transaction or lock', () =>
		withBoundDatabase(
			{ definition: { ...definition, connections: { test: UNOPENED_POSTGRES } } },
			(database) => {
				expect(buildSelectQuery(table).text).not.toInclude(' FOR ');
				const stockQuery = database.table(table);

				expect(stockQuery.clone().lockForUpdate().getOptions().lock?.mode).toBe('update');
			},
		));
});
