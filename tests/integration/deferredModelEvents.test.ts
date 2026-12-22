import { expect, spyOn, test } from 'bun:test';

import { valueService } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import {
	type AfterCommitModelListener,
	type AfterCommitModelRegistration,
	modelEffects,
	type TransactionalModelListener,
} from '@getstrata/core/database/definitions';
import {
	DB,
	defineModel,
	field,
	Model,
	type ModelAttributes,
	modelTable,
} from '@getstrata/core/database/model';
import { defineTable } from '@getstrata/core/database/table';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { createApplication } from '@getstrata/core/runtime/application';

import type { DatabaseConnection } from '../../src/core/database/connectionContracts';
import { withBoundDatabase } from '../helpers/boundTableHarness';
import { withIsolatedBoundDatabase } from '../helpers/isolatedBoundDatabase';
import {
	createIsolatedPostgres,
	isolatedConnection,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
	UNOPENED_POSTGRES,
} from '../helpers/isolatedPostgres';

class RecordModel extends Model<Item, 'id'> {}

type Item = { id: number; name: string };

const items = defineTable<Item, 'id'>({
	name: 'orders',
	primaryKey: 'id',
	columns: ['id', 'name'],
});

class FakeConnection implements DatabaseConnection {
	private readonly responses: unknown[][] = [];

	queue(rows: unknown[]): void {
		this.responses.push(rows);
	}

	async unsafe<T>(): Promise<T[]> {
		return (this.responses.shift() ?? []) as T[];
	}
}

test('keeps model create events until an explicit transaction commits', async () => {
	const connection = new FakeConnection();

	const seen: string[] = [];

	const listener = createServiceToken<AfterCommitModelListener<Item>>('orders.created');

	const definition = defineModel({
		name: 'Items',
		table: items,
		dependencies: [],
		attributes: { guarded: [], timestamps: false },
		construct: (state, binding) => new RecordModel(state, binding),
		effects: [{ action: 'created', afterCommit: listener }],
	});

	connection.queue([{ id: 1, name: 'pending' }]);
	connection.queue([{ id: 2, name: 'committed' }]);
	await withBoundDatabase(
		{
			connection,
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
				models: [definition],
			},
			services: [
				valueService(listener, () => {
					seen.push('created');
				}),
			],
		},
		async (database) => {
			await database.transaction(async (tx) => {
				await tx.model(definition).create({ id: 1, name: 'pending' });
				expect(seen).toEqual([]);
			});
			await expect(
				database.transaction(async (tx) => {
					await tx.model(definition).create({ id: 2, name: 'committed' });
					throw new Error('rolled back');
				}),
			).rejects.toThrow('rolled back');
			expect(seen).toEqual(['created']);
		},
	);
});

test('model effects promote successful children in order and discard failed child or outer publications', async () => {
	const seen: number[] = [];

	const listener = createServiceToken<AfterCommitModelListener<Item>>('owned.orders.created');

	const definition = defineModel({
		name: 'OwnedOrders',
		table: items,
		dependencies: [],
		attributes: { guarded: [], timestamps: false },
		construct: (state, binding) => new RecordModel(state, binding),
		effects: [{ action: 'created', afterCommit: listener }],
	});

	const isolated = await createIsolatedPostgres('b4_deferred');

	const app = createApplication({
		providers: [isolatedPostgresProvider(isolated)],
		services: [
			valueService(listener, (row) => {
				seen.push(row.id);
			}),
			...createDatabaseBindings({
				default: 'main',
				connections: { main: isolatedConnection(isolated) },
				models: [definition],
			}),
		],
	});

	const failures: unknown[] = [];

	try {
		await startIsolatedPostgresApplication(app, [isolated]);
		await app.run(async (scope) => {
			const database = scope.resolve(DATABASE_SESSION_TOKEN);

			await database.execute({
				text: 'CREATE TABLE orders(id INTEGER PRIMARY KEY,name TEXT)',
				params: [],
			});
			await database.transaction(() => 'empty');
			expect(seen).toEqual([]);
			await database.transaction(async (parent) => {
				await parent.model(definition).create({ id: 1, name: 'parent' });
				await parent.transaction(async (child) => {
					await child.model(definition).create({ id: 2, name: 'promoted' });
				});
				const result = await parent.transaction(async (child) => {
					await child.model(definition).create({ id: 3, name: 'discarded' });
					child.requestRollback();

					return false;
				});

				expect(result).toBe(false);
				expect(seen).toEqual([]);
				await parent.model(definition).create({ id: 4, name: 'parent-last' });
			});
			expect(seen).toEqual([1, 2, 4]);
			expect(
				await database.execute({ text: 'SELECT id FROM orders ORDER BY id', params: [] }),
			).toEqual([{ id: 1 }, { id: 2 }, { id: 4 }]);
			await expect(
				database.transaction(async (parent) => {
					await parent.model(definition).create({ id: 5, name: 'outer-failure' });
					await parent.transaction(async (child) => {
						await child.model(definition).create({ id: 6, name: 'promoted-then-failed' });
					});
					expect(seen).toEqual([1, 2, 4]);
					throw new Error('outer rollback');
				}),
			).rejects.toThrow('outer rollback');
			expect(seen).toEqual([1, 2, 4]);
			expect(
				await database.execute({ text: 'SELECT id FROM orders ORDER BY id', params: [] }),
			).toEqual([{ id: 1 }, { id: 2 }, { id: 4 }]);
		});
	} catch (error) {
		failures.push(error);
	} finally {
		try {
			const stopped = await app.stop();

			if (!stopped.successful) {
				failures.push(new Error('Model composition cleanup failed', { cause: stopped }));
			}
		} catch (error) {
			failures.push(error);
		}
	}

	if (failures.length === 1) {
		throw failures[0];
	}

	if (failures.length) {
		throw new AggregateError(failures, 'Model composition and cleanup failed');
	}
});

class Order extends defineModel({
	table: 'orders',
	fields: { id: field.number(), name: field.string() },
}) {
	static $fillable = ['name'] as const;
	static $timestamps = false;
}

test('repeated after-commit registrations run once with an explicit database outside either write scope', async () => {
	const connection = new FakeConnection();

	const events: string[] = [];

	const listener = createServiceToken<AfterCommitModelListener<Item>>('order.scope');

	await withBoundDatabase(
		{
			connection,
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
				models: [Order],
				modelEffects: [
					modelEffects(Order, [{ action: 'created', afterCommit: listener }]),
					modelEffects(Order, [{ action: 'created', afterCommit: listener }]),
				],
			},
			services: [
				valueService(listener, (row, context) => {
					expect(context.database.model(Order).query()).toBeDefined();
					expect(() => Order.query()).toThrow('active model scope');
					events.push(row.name);
				}),
			],
		},
		(database) =>
			DB.run(database, async () => {
				connection.queue([{ id: 1, name: 'direct' }]);
				await Order.create({ name: 'direct' });
				expect(events).toEqual(['direct']);
				expect(Order.query()).toBeDefined();
				await DB.transaction(async () => {
					connection.queue([{ id: 2, name: 'transaction' }]);
					await Order.create({ name: 'transaction' });
					expect(events).toEqual(['direct']);
				});
				expect(events).toEqual(['direct', 'transaction']);
				expect(Order.query()).toBeDefined();
			}),
	);
});

test('set-based writes cannot skip required row publications, even inside a transaction', async () => {
	const connection = new FakeConnection();

	const execute = spyOn(connection, 'unsafe');

	const created = createServiceToken<AfterCommitModelListener<Item>>('required.create');

	const bulk = createServiceToken<AfterCommitModelRegistration<Item>>('bulk.create');

	const updated = createServiceToken<TransactionalModelListener<Item, 'id'>>('required.update');

	const removed = createServiceToken<AfterCommitModelListener<{ id: number }>>('required.delete');

	const unexpected = () => {
		throw new Error('Rejected write published an event.');
	};

	await withBoundDatabase(
		{
			connection,
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
				models: [Order],
				modelEffects: [
					modelEffects(Order, [
						{ action: 'created', afterCommit: bulk },
						{ action: 'created', afterCommit: created },
						{ action: 'updated', transactional: updated },
						{ action: 'force-deleted', afterCommit: removed },
					]),
				],
			},
			services: [
				valueService(bulk, { register: unexpected, registerBulk: unexpected }),
				valueService(created, unexpected),
				valueService(updated, unexpected),
				valueService(removed, unexpected),
			],
		},
		(database) =>
			DB.run(database, () =>
				DB.transaction(async () => {
					expect(await Order.insertMany([])).toBe(0);
					await expect(Order.insertMany([{ name: 'batch' }])).rejects.toThrow(
						'created row effects',
					);
					await expect(Order.where({ id: 1 }).update({ name: 'batch' })).rejects.toThrow(
						'updated row effects',
					);
					await expect(Order.where({ id: 1 }).delete()).rejects.toThrow(
						'force-deleted row effects',
					);
					expect(execute).not.toHaveBeenCalled();
				}),
			),
	);
});

test('soft-delete row effects guard only the affected model action and remain commit-aware', async () => {
	class Shipment extends defineModel({
		table: 'shipments',
		fields: { id: field.number(), name: field.string(), deleted_at: field.timestamp().nullable() },
		softDeletes: true,
	}) {
		static $timestamps = false;
		static $fillable = ['name'] as const;
	}

	const removed =
		createServiceToken<AfterCommitModelListener<ModelAttributes<Shipment>>>('shipment.removed');

	const events: number[] = [];

	await withIsolatedBoundDatabase(
		'shipment_effects',
		{
			definition: {
				default: 'main',
				models: [Shipment],
				modelEffects: [modelEffects(Shipment, [{ action: 'deleted', afterCommit: removed }])],
			},
			services: [
				valueService(removed, (row) => {
					events.push(row.id);
				}),
			],
		},
		(database) =>
			DB.run(database, async () => {
				await database.execute({
					text: 'CREATE TABLE shipments(id serial PRIMARY KEY, name TEXT, deleted_at timestamptz)',
					params: [],
				});
				expect(await Shipment.insertMany([{ name: 'parcel' }])).toBe(1);
				expect(await Shipment.where({ id: 1 }).update({ name: 'updated' })).toBe(1);
				await expect(Shipment.where({ id: 1 }).delete()).rejects.toThrow('deleted row effects');
				expect((await Shipment.findOrFail(1)).get('name')).toBe('updated');
				expect(events).toEqual([]);
				const table = DB.table(modelTable(Shipment));

				expect(await table.clone().where({ id: 1 }).delete()).toBe(1);
				expect(await Shipment.count()).toBe(0);
				expect(events).toEqual([]);
				await table.restoreById(1);
				await DB.transaction(async () => {
					await (await Shipment.findOrFail(1)).delete();
					expect(events).toEqual([]);
				});
				expect(events).toEqual([1]);
			}),
	);
});
