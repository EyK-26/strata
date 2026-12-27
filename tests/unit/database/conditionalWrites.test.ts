import { expect, test } from 'bun:test';

import { valueService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import type {
	AfterCommitModelListener,
	TransactionalModelListener,
} from '#core/database/definitions';
import { QueryInputError } from '#core/database/errors';
import { defineModel, field, modelEffects, op } from '#core/database/model';
import { buildConditionalWriteQuery } from '#core/database/query';
import { postgresDialect } from '#core/database/sqlDialects';
import { defineTable } from '#core/database/table';

import { withBoundDatabase, withTables } from '../../helpers/boundTableHarness';
import { UNOPENED_POSTGRES } from '../../helpers/isolatedPostgres';

const table = defineTable<
	{ id: number; owner: string; stock: number; deleted_at: Date | null },
	'id'
>({ name: 'stock', primaryKey: 'id', columns: ['id', 'owner', 'stock', 'deleted_at'] });

test('conditional mutation binding and RETURNING on PostgreSQL', () => {
	const built = buildConditionalWriteQuery(
		postgresDialect,
		table,
		'update',
		{ stock: 9 },
		{ where: { id: 1, owner: "old'; DROP TABLE stock;--" } },
	);

	expect(built.params).toEqual([9, 1, "old'; DROP TABLE stock;--"]);
	expect(built.text).not.toContain('DROP TABLE');
	expect(built.text).toContain('RETURNING');
	expect(built.text).toContain('"stock"."owner" = $3');
});
test('empty predicates and unsupported selection options are rejected before mutation', async () => {
	let writes = 0;

	const connection = {
		async unsafe<T>(): Promise<T[]> {
			writes++;

			return [];
		},
	};

	await withTables(connection, [table] as const, async ([stockQuery]) => {
		await expect(stockQuery.clone().update({ stock: 2 })).rejects.toThrow('predicate');
		await expect(stockQuery.clone().where({}).delete()).rejects.toThrow('predicate');
		await expect(
			stockQuery
				.clone()
				.where({ id: op({ notIn: [] }) })
				.delete(),
		).rejects.toThrow('empty NOT IN');
		await expect(stockQuery.findById([1] as never)).rejects.toThrow(QueryInputError);
		await expect(stockQuery.findById(op({ eq: 1 }) as never)).rejects.toThrow(QueryInputError);
		await expect(
			stockQuery
				.clone()
				.withSubqueryCount('total', 'SELECT 1')
				.where({ id: 1 })
				.update({ stock: 2 }),
		).rejects.toThrow('do not support');
		for (const options of [
			{ limit: 1 },
			{ orderBy: { column: 'id' as const } },
			{ lock: { mode: 'update' as const } },
			{ groupBy: 'id' },
		]) {
			await expect(
				stockQuery
					.clone()
					.withOptions({ where: { id: 1 }, ...options })
					.update({ stock: 2 }),
			).rejects.toThrow('do not support');
		}

		expect(writes).toBe(0);
		expect(() =>
			buildConditionalWriteQuery(postgresDialect, table, 'update', {}, { where: { id: 1 } }),
		).toThrow('value');
		for (const [changes, message] of [
			[JSON.parse('{"id":2}'), 'non-primary'],
			[
				JSON.parse('{"stock;DROP":2}'),
				'Write values include undeclared column stock;DROP on stock.',
			],
		] as const) {
			expect(() =>
				buildConditionalWriteQuery(postgresDialect, table, 'update', changes, {
					where: { id: 1 },
				}),
			).toThrow(message);
		}

		expect(() =>
			buildConditionalWriteQuery(
				postgresDialect,
				table,
				'update',
				{ stock: 2 },
				{ where: { id: 1 } },
				[],
			),
		).toThrow('nonempty');
	});
});
test('protected predicates survive OR, and deletes respect soft-deletion scopes', async () => {
	const softTable = { ...table, softDeletes: true };

	await withTables(
		{
			async unsafe<T>() {
				return [] as T[];
			},
		},
		[softTable] as const,
		async ([stockQuery], database) => {
			const options = stockQuery
				.clone()
				.where({ owner: 'tenant-owner' })
				.protectWhere()
				.where({ id: 1 })
				.orWhere({ id: 2 })
				.getOptions();

			const query = buildConditionalWriteQuery(
				database.dialect,
				stockQuery.getTable(),
				'delete',
				{},
				options,
			);

			expect(query.text).toStartWith('UPDATE "stock" SET "deleted_at" = $1');
			expect(query.text).toContain('"stock"."deleted_at" IS NULL');
			expect(query.params.slice(1)).toEqual(['tenant-owner', 1, 2]);
			expect(query.text).toContain('AND (');
			expect(
				buildConditionalWriteQuery(database.dialect, table, 'delete', {}, { where: { id: 1 } })
					.text,
			).toStartWith('DELETE FROM');
		},
	);
});
test('bulk writes reject required row effects before SQL without synthesizing events for other operations', async () => {
	let calls = 0;

	let writes = 0;

	type Row = { id: number; owner: string; stock: number; deleted_at: Date | null };

	const immediate = createServiceToken<AfterCommitModelListener<Row>>('row');

	const transactional = createServiceToken<TransactionalModelListener<Row, 'id'>>('transactional');

	class StockEvent extends defineModel({
		name: 'StockEvents',
		table: 'stock',
		fields: {
			id: field.number(),
			owner: field.string(),
			stock: field.number(),
			deleted_at: field.nullable(field.timestamp()),
		},
	}) {
		static $guarded = [];
		static $timestamps = false;
	}

	await withBoundDatabase(
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
				models: [StockEvent],
				modelEffects: [
					modelEffects(StockEvent, [{ action: 'updated', afterCommit: immediate, transactional }]),
				],
			},
			connection: {
				async unsafe<T>() {
					writes++;

					return [{ id: 1 }] as T[];
				},
			},
			services: [
				valueService(immediate, () => {
					calls++;
				}),
				valueService(transactional, () => {
					calls++;
				}),
			],
		},
		async (database) => {
			const stock = database.model(StockEvent);

			await expect(stock.query().where({ id: 1 }).update({ stock: 1 })).rejects.toThrow(
				'Bulk writes cannot deliver updated row effects',
			);
			expect(writes).toBe(0);
			expect(calls).toBe(0);
			expect(await stock.query().where({ id: 1 }).delete()).toBe(1);
			expect(await database.table(table).where({ id: 2 }).update({ stock: 1 })).toBe(1);
			expect(writes).toBe(2);
			expect(calls).toBe(0);
		},
	);
});
