import { expect, test } from 'bun:test';

import { valueService } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { BaseRepository } from '@getstrata/core/database/baseRepository';
import {
	type AfterCommitRepositoryListener,
	defineRepository,
	type TransactionalRepositoryListener,
} from '@getstrata/core/database/definitions';
import { currentSqlDialect } from '@getstrata/core/database/dialect';
import { QueryInputError } from '@getstrata/core/database/errors';
import { op } from '@getstrata/core/database/model';
import { buildConditionalWriteQuery } from '@getstrata/core/database/query';
import { postgresDialect } from '@getstrata/core/database/sqlDialects';
import { defineTable } from '@getstrata/core/database/table';

import { withRepositories } from '../../helpers/boundRepositoryHarness';

const table = defineTable<
	{ id: number; owner: string; stock: number; deleted_at: Date | null },
	'id'
>({ name: 'stock', primaryKey: 'id', columns: ['id', 'owner', 'stock', 'deleted_at'] });

test('conditional mutation binding and RETURNING on PostgreSQL', () => {
	const built = buildConditionalWriteQuery(
		currentSqlDialect(),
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

	const definition = defineRepository({
		name: 'Stock',
		table,
		dependencies: [],
		create: (binding) => new BaseRepository(binding),
	});

	await withRepositories(connection, [definition] as const, async ([repo]) => {
		await expect(repo.query().update({ stock: 2 })).rejects.toThrow('predicate');
		await expect(repo.query().where({}).delete()).rejects.toThrow('predicate');
		await expect(
			repo
				.query()
				.where({ id: op({ notIn: [] }) })
				.delete(),
		).rejects.toThrow('empty NOT IN');
		await expect(repo.findById([1] as never)).rejects.toThrow(QueryInputError);
		await expect(repo.findById(op({ eq: 1 }) as never)).rejects.toThrow(QueryInputError);
		for (const options of [
			{ limit: 1 },
			{ orderBy: { column: 'id' as const } },
			{ lock: { mode: 'update' as const } },
			{ groupBy: 'id' },
			{ select: [] },
		]) {
			await expect(
				repo.updateWhere({ stock: 2 }, { where: { id: 1 }, ...options }),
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
	const definition = defineRepository({
		name: 'SoftStock',
		table: { ...table, softDeletes: true },
		dependencies: [],
		create: (binding) => new BaseRepository(binding),
	});

	await withRepositories(
		{
			async unsafe<T>() {
				return [] as T[];
			},
		},
		[definition] as const,
		async ([repo], database) => {
			const options = repo
				.query()
				.where({ owner: 'tenant-owner' })
				.protectWhere()
				.where({ id: 1 })
				.orWhere({ id: 2 })
				.getOptions();

			const query = buildConditionalWriteQuery(
				database.dialect,
				repo.getTable(),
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
test('bulk writes do not synthesize row observer or transactional-listener events', async () => {
	let calls = 0;

	type Row = { id: number; owner: string; stock: number; deleted_at: Date | null };

	const immediate = createServiceToken<AfterCommitRepositoryListener<Row>>('row');

	const transactional =
		createServiceToken<TransactionalRepositoryListener<Row, 'id'>>('transactional');

	const definition = defineRepository({
		name: 'StockEvents',
		table,
		dependencies: [],
		create: (binding) => new BaseRepository(binding),
		effects: [{ action: 'updated', afterCommit: immediate, transactional }],
	});

	await withRepositories(
		{
			async unsafe<T>() {
				return [{ id: 1 }] as T[];
			},
		},
		[definition] as const,
		async ([repo]) => {
			expect(await repo.query().where({ id: 1 }).update({ stock: 1 })).toBe(1);
			expect(calls).toBe(0);
		},
		[
			valueService(immediate, () => {
				calls++;
			}),
			valueService(transactional, () => {
				calls++;
			}),
		],
	);
});
