import { expect, test } from 'bun:test';

import { valueService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import { modelEffects } from '#core/database/definitions';
import type { AfterCommitModelListener } from '#core/database/definitions';
import { defineModel, field } from '#core/database/model';
import { defineTable } from '#core/database/table';
import { getTableBinding, type TableQuery } from '#core/database/tableQuery';

import { withBoundDatabase, withTables } from '../../helpers/boundTableHarness';
import type { DatabaseConnection } from '../../helpers/databaseConnection';
import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';
import { UNOPENED_POSTGRES } from '../../helpers/isolatedPostgres';

type RecordRow = { id: number; scope: string };

const table = defineTable<RecordRow, 'id'>({
	name: 'rebinding_records',
	primaryKey: 'id',
	columns: ['id', 'scope'],
});

class RecordingConnection implements DatabaseConnection {
	readonly calls: Array<{ query: string; params: readonly unknown[] }> = [];
	constructor(private readonly row: RecordRow) {}
	async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
		this.calls.push({ query, params });

		return [this.row] as T[];
	}
}

class ScopedRecord extends defineModel({
	table: 'rebinding_records',
	fields: { id: field.number(), scope: field.string() },
}) {
	static $guarded = [];
	static $timestamps = false;

	#label = 'tenant scoped';

	label() {
		return this.#label;
	}
}

const listener = createServiceToken<AfterCommitModelListener<RecordRow>>('records.created');

test('table queries have independent plans and retain their original session', async () => {
	const originalConnection = new RecordingConnection({ id: 1, scope: 'original' });

	const reboundConnection = new RecordingConnection({ id: 2, scope: 'rebound' });

	let original!: TableQuery<RecordRow, 'id'>;

	await withTables(originalConnection, [table] as const, async ([query], database) => {
		original = query.where({ scope: 'original' });
		expect(database.table(table).getOptions().where).toEqual({});
	});

	await withTables(reboundConnection, [table] as const, async ([rebound], database) => {
		expect(rebound).not.toBe(original);
		expect(getTableBinding(rebound).table).toEqual(getTableBinding(original).table);
		expect(database.table(table)).not.toBe(rebound);
		expect(await rebound.findById(2)).toEqual({ id: 2, scope: 'rebound' });
		await expect(original.findById(1)).rejects.toThrow();
	});

	expect(originalConnection.calls).toHaveLength(0);
	expect(reboundConnection.calls).toHaveLength(1);
});

test('model subclasses keep native private state across independent bindings', async () => {
	const connections = [2, 3, 1].map((id) => new RecordingConnection({ id, scope: 'tenant' }));

	const rows = await Promise.all(
		connections.map((connection) =>
			withBoundDatabase(
				{
					definition: {
						default: 'main',
						connections: { main: UNOPENED_POSTGRES },
						models: [ScopedRecord],
					},
					connection,
				},
				async (database) => {
					const bound = database.model(ScopedRecord);

					const row = await bound.query().first();

					expect(row).toBeInstanceOf(ScopedRecord);
					expect(row?.label()).toBe('tenant scoped');
					expect(database.model(ScopedRecord)).toBe(bound);

					return row;
				},
			),
		),
	);

	expect(rows[0]).not.toBe(rows[1]);
	expect(rows.map((row) => row?.id)).toEqual([2, 3, 1]);

	for (const connection of connections) {
		expect(connection.calls).toHaveLength(1);
	}
});

test('after-commit effects retain transaction ownership', async () => {
	const received: unknown[] = [];

	class Created extends ScopedRecord {}

	await withIsolatedBoundDatabase(
		'b1_rebinding',
		{
			definition: {
				default: 'main',
				models: [Created],
				modelEffects: [modelEffects(Created, [{ action: 'created', afterCommit: listener }])],
			},
			services: [
				valueService(listener, (row) => {
					received.push(row);
				}),
			],
		},
		async (database) => {
			await database.execute({
				text: 'CREATE TABLE rebinding_records(id SERIAL PRIMARY KEY, scope TEXT NOT NULL)',
				params: [],
			});
			const original = database.model(Created);

			await expect(
				database.transaction(async (transaction) => {
					const bound = transaction.model(Created);

					expect(bound).not.toBe(original);
					await bound.create({ id: 1, scope: 'tenant' });
					expect((await bound.all()).map((row) => row.id)).toEqual([1]);
					expect(received).toEqual([]);
					throw new Error('Roll back rebound model write');
				}),
			).rejects.toThrow('Roll back rebound model write');
			expect(await original.all()).toEqual([]);
			expect(received).toEqual([]);
			await database.transaction(async (transaction) => {
				await transaction.model(Created).create({ id: 2, scope: 'tenant' });
				expect(received).toEqual([]);
			});
			expect(received).toEqual([{ id: 2, scope: 'tenant' }]);
			expect((await original.all()).map((row) => row.id)).toEqual([2]);
			expect(database.model(Created)).toBe(original);
		},
	);
});
