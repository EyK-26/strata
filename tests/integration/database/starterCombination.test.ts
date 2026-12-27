import { expect, spyOn, test } from 'bun:test';

import { verifyPassword } from '#core/auth/password';
import { valueService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import {
	type BoundModel,
	type ModelObserver,
	modelObserverEffects,
} from '#core/database/definitions';
import type { Model } from '#core/database/model';
import { defineModel, field } from '#core/database/modelAuthoring';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

type OrderRow = { id: number; reference: string; status: string };

type LineRow = { id: number; order_id: number; name: string };

class LineEntity extends defineModel({
	table: 'lines',
	fields: { id: field.number(), order_id: field.number(), name: field.string() },
}) {
	static $guarded = [];
	static $timestamps = false;
}

class OrderEntity extends defineModel({
	table: 'orders',
	fields: { id: field.number(), reference: field.string(), status: field.string() },
}) {
	static $guarded = [];
	static $timestamps = false;

	lines() {
		return this.hasMany(LineEntity, 'order_id');
	}
	recentLines() {
		return this.lines().orderBy({ id: 'DESC' }).limit(2);
	}
}

type Fixture = {
	Order: BoundModel<OrderRow, 'id', OrderEntity>;
	Line: BoundModel<LineRow, 'id', LineEntity>;
	HashedOrder: BoundModel<OrderRow, 'id', OrderEntity>;
	Cancelled: BoundModel<OrderRow, 'id', OrderEntity>;
};

async function fixture(
	check: (models: Fixture) => Promise<void>,
	options: {
		observer?: ModelObserver<OrderEntity>;
		hashedObserver?: ModelObserver<OrderEntity>;
		cancelEvent?: 'saving' | 'creating';
	} = {},
) {
	const Observer = createServiceToken<ModelObserver<OrderEntity>>('order-observer');

	const HashObserver = createServiceToken<ModelObserver<OrderEntity>>('hashed-order-observer');

	const CancelObserver = createServiceToken<ModelObserver<OrderEntity>>('cancelled-order-observer');

	class Hash extends OrderEntity {
		static $casts = { status: 'hashed' as const };
	}

	class Cancel extends OrderEntity {
		static $casts = { status: 'hashed' as const };
	}

	await withIsolatedBoundDatabase(
		'b1_starter',
		{
			definition: {
				models: [OrderEntity, LineEntity, Hash, Cancel],
				modelEffects: [
					modelObserverEffects(OrderEntity, Observer),
					modelObserverEffects(Hash, HashObserver),
					modelObserverEffects(Cancel, CancelObserver),
				],
			},
			services: [
				valueService(Observer, options.observer ?? {}),
				valueService(HashObserver, options.hashedObserver ?? {}),
				valueService(
					CancelObserver,
					options.cancelEvent ? { [options.cancelEvent]: () => false } : {},
				),
			],
		},
		async (db) => {
			await db.execute({
				text: "CREATE TABLE orders(id SERIAL PRIMARY KEY,reference TEXT,status TEXT DEFAULT 'draft')",
				params: [],
			});
			await db.execute({
				text: 'CREATE TABLE lines(id SERIAL PRIMARY KEY,order_id INTEGER,name TEXT)',
				params: [],
			});
			await check({
				Order: db.model(OrderEntity),
				Line: db.model(LineEntity),
				HashedOrder: db.model(Hash),
				Cancelled: db.model(Cancel),
			});
		},
	);
}

test('offset pages attach the same model relations as get and keyset, including empty pages', async () => {
	await fixture(async ({ Order, Line }) => {
		const order = await Order.create({ reference: 'one' });

		await Line.create({ order_id: order.id, name: 'line' });
		const get = await Order.with('lines').get();

		const page = await Order.with('lines').paginate({ page: 1, perPage: 10 });

		const keyset = await Order.with('lines').keysetPaginate({
			perPage: 10,
			orderBy: [{ column: 'id', direction: 'asc' }],
		});

		expect(page.data[0]?.loaded('lines')).toHaveLength(1);
		expect(JSON.stringify(page.data)).toBe(JSON.stringify(get));
		expect(JSON.stringify(page.data)).toBe(JSON.stringify(keyset.data));
		expect(page.meta.total).toBe(1);
		expect((await Order.with('lines').paginate({ page: 2, perPage: 10 })).data).toEqual([]);
	});
});

test("eager limits retain each parent's ordered children", async () => {
	await fixture(async ({ Order, Line }) => {
		for (const reference of ['one', 'two', 'empty']) {
			const order = await Order.create({ reference });

			if (reference !== 'empty') {
				for (let i = 0; i < 3; i++) {
					await Line.create({ order_id: order.id, name: String(i) });
				}
			}
		}

		const parents = await Order.query().orderBy({ id: 'ASC' }).get();

		const lazy = await Promise.all(
			parents.map(async (parent) =>
				(await parent.recentLines().get()).map((line) => {
					if (typeof line.id !== 'number') {
						throw new Error('Expected numeric identity');
					}

					return line.id;
				}),
			),
		);

		const eager = (await Order.with('recentLines').orderBy({ id: 'ASC' }).get()).map((parent) =>
			(parent.loaded('recentLines') as LineEntity[]).map((line) => line.id),
		);

		expect(lazy).toEqual([[3, 2], [6, 5], []]);
		expect(eager).toEqual(lazy);
	});
});

for (const event of ['saving', 'creating'] as const) {
	test(`bound create persists async ${event} edits like instance save`, async () => {
		await fixture(
			async ({ Order }) => {
				const created = await Order.create({ reference: 'static', status: 'original' });

				const saved = Order.newFromRecord({ reference: 'instance', status: 'original' }, false);

				await saved.save();
				expect(created.get('status')).toBe('awaiting-payment');
				expect((await Order.findOrFail(created.id)).get('status')).toBe(saved.get('status'));
			},
			{
				observer: {
					[event]: async (model: Model<OrderRow, 'id'>) => {
						await Promise.resolve();
						model.mergeAttributes({ status: 'awaiting-payment' });
					},
				},
			},
		);
	});
}

test('trusted forced attributes retain priority over observer edits', async () => {
	await fixture(
		async ({ Order }) => {
			const created = await Order.create(
				{ reference: 'forced', status: 'request' },
				{ status: 'trusted' },
			);

			expect(created.get('status')).toBe('trusted');
			expect((await Order.findOrFail(created.id)).get('status')).toBe('trusted');
		},
		{
			observer: {
				creating: (model) => {
					model.mergeAttributes({ status: 'observer' });
				},
			},
		},
	);
});

test('bound create observers retain resolved initial hashes and their replacement is hashed before SQL', async () => {
	const seen: unknown[] = [];

	await fixture(
		async ({ Order, HashedOrder }) => {
			const created = await HashedOrder.create({ reference: 'hashed', status: 'input-secret' });

			expect(seen).toHaveLength(1);
			expect(await verifyPassword('input-secret', String(seen[0]))).toBe(true);
			const stored = (await Order.findOrFail(created.id)).get('status');

			expect(await verifyPassword('observer-secret', stored)).toBe(true);
			expect(await verifyPassword('input-secret', stored)).toBe(false);
		},
		{
			hashedObserver: {
				creating: async (model) => {
					seen.push(model.get('status'));
					await Promise.resolve();
					model.mergeAttributes({ status: 'observer-secret' });
				},
			},
		},
	);
});

for (const event of ['saving', 'creating'] as const) {
	test(`cancelled ${event} prevents changed-field casts and inserts`, async () => {
		const hash = spyOn(Bun.password, 'hash');

		await fixture(
			async ({ Order, Cancelled }) => {
				await expect(Cancelled.create({ reference: 'cancelled', status: 'draft' })).rejects.toThrow(
					'cancelled by an observer',
				);
				expect(hash).toHaveBeenCalledTimes(1);
				expect(await Order.count()).toBe(0);
			},
			{
				cancelEvent: event,
			},
		).finally(() => hash.mockRestore());
	});
}
