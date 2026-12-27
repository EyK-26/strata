import { describe, expect, spyOn, test } from 'bun:test';

import { valueService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import {
	type AfterCommitModelListener,
	type AfterCommitModelRegistration,
	type BoundModel,
	defineModel,
	type ModelObserver,
} from '#core/database/definitions';
import { Model } from '#core/database/model';
import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

type Row = {
	id: number;
	title: string;
	qty: number;
	meta: { tags: string[] };
	password: string;
	note: string | null;
	blob: Uint8Array;
};

const table = defineTable<Row, 'id'>({
	name: 'dirty_items',
	primaryKey: 'id',
	columns: ['id', 'title', 'qty', 'meta', 'password', 'note', 'blob'],
});

class Entity extends Model<Row, 'id'> {}

const Observer = createServiceToken<ModelObserver<Entity>>('dirty-observer');

const Updated = createServiceToken<AfterCommitModelListener<Row>>('dirty-updated');

const BulkUpdated = createServiceToken<AfterCommitModelRegistration<Row>>('dirty-bulk-updated');

function itemDefinition(afterCommit: typeof Updated | typeof BulkUpdated) {
	return defineModel({
		name: 'Item',
		table,
		effects: [{ action: 'updated', afterCommit }],
		dependencies: [],
		attributes: {
			guarded: [],
			timestamps: false,
			casts: { meta: 'json-text', password: 'hashed' },
		},
		observers: [Observer],
		construct: (state, binding) => new Entity(state, binding),
	});
}

const definition = itemDefinition(Updated);

async function withDirty(
	work: (context: {
		Item: BoundModel<Row, 'id', Entity>;
		db: DatabaseSession;
		writes: string[];
		events: unknown[];
	}) => Promise<void>,
	options: {
		bulk?: boolean;
		observer?: ModelObserver<Entity>;
		listener?: AfterCommitModelListener<Row>;
	} = {},
) {
	const writes: string[] = [];

	const events: unknown[] = [];

	const selected = options.bulk ? itemDefinition(BulkUpdated) : definition;

	await withIsolatedBoundDatabase(
		'b1_dirty',
		{
			definition: {
				default: 'main',

				models: [selected],
			},
			services: [
				valueService(Observer, options.observer ?? {}),
				valueService(BulkUpdated, {
					register(row, schedule) {
						return schedule(() => {
							events.push(row);
						});
					},
					registerBulk(affected, schedule) {
						return schedule(() => {
							events.push(affected);
						});
					},
				}),
				valueService(
					Updated,
					options.listener ??
						((row) => {
							events.push(row);
						}),
				),
			],
			observe: (statement) => {
				if (statement.text.startsWith('UPDATE')) {
					writes.push(statement.text);
				}
			},
		},
		async (db) => {
			await db.execute({
				text: 'CREATE TABLE dirty_items(id SERIAL PRIMARY KEY, title TEXT NOT NULL, qty INTEGER CHECK(qty >= 0), meta TEXT, password TEXT, note TEXT, blob BYTEA)',
				params: [],
			});
			await db.execute({
				text: "INSERT INTO dirty_items VALUES(1, 'original', 10, '{\"tags\":[\"a\"]}', '$2b$12$existing', 'note', '\\x0102')",
				params: [],
			});
			await work({ Item: db.model(selected), db, writes, events });
		},
	);
}

describe('changed-field model writes', () => {
	test('a bulk password change cannot bypass a required per-row update listener', async () => {
		await withDirty(async ({ Item, writes, events, db }) => {
			await expect(Item.where({ qty: 10 }).update({ password: 'blocked' })).rejects.toThrow(
				'Bulk writes cannot deliver updated row effects',
			);
			expect(writes).toEqual([]);
			expect(events).toEqual([]);
			expect(await db.execute({ text: 'SELECT password FROM dirty_items', params: [] })).toEqual([
				{ password: '$2b$12$existing' },
			]);
		});
	});

	test('bulk model updates hash passwords before writing each matching row', async () => {
		await withDirty(
			async ({ Item, db, events, writes }) => {
				await db.execute({
					text: "INSERT INTO dirty_items(id, title, qty) VALUES (2, 'second', 10)",
					params: [],
				});
				const password = 'bulk replacement';

				expect(await Item.where({ qty: 10 }).update({ password })).toBe(2);

				expect(writes).toHaveLength(1);
				expect(events).toEqual([2]);

				const rows = await db.execute<{ password: string }>({
					text: 'SELECT password FROM dirty_items',
					params: [],
				});

				expect(rows).toHaveLength(2);

				for (const row of rows) {
					expect(row.password).not.toBe(password);
					expect(await Bun.password.verify(password, row.password)).toBe(true);
				}
			},
			{ bulk: true },
		);
	});

	test('independent edits from stale models survive and RETURNING resets the snapshot', async () => {
		await withDirty(async ({ Item, writes }) => {
			const first = await Item.findOrFail(1);

			const second = await Item.findOrFail(1);

			await first.update({ title: 'new title', note: null });
			await second.update({ qty: 11 });
			expect(second.toObject()).toMatchObject({ title: 'new title', qty: 11, note: null });
			expect(writes[1]).not.toContain('"title" =');
			expect(writes[1]).not.toContain('"password" =');
			await second.save();
			expect(writes).toHaveLength(2);
			await first.update({ title: 'final' });
			expect((await Item.findOrFail(1)).toObject()).toMatchObject({
				title: 'final',
				qty: 11,
				note: null,
			});
		}, {});
	});
	test('a missing row is refused with the model and id it was asked for', async () => {
		await withDirty(async ({ Item }) => {
			const gone = (id: number) => ({
				message: `Item ${id} not found.`,
				record: { model: 'Item', id: String(id) },
			});

			await expect(Item.findOrFail(9999)).rejects.toMatchObject(gone(9999));
			await expect(Item.query().findOrFail(9998)).rejects.toMatchObject(gone(9998));

			await expect(Item.query().where({ id: 9997 }).sole()).rejects.toThrow('Record not found.');

			const stale = await Item.findOrFail(1);

			await (await Item.findOrFail(1)).delete();
			await expect(stale.refresh()).rejects.toMatchObject(gone(1));
			await expect(stale.increment('qty')).rejects.toMatchObject(gone(1));
		}, {});
	});
	test('no-op saves run pre-write/saved hooks but issue no SQL or updated event', async () => {
		const hooks: string[] = [];

		await withDirty(
			async ({ Item, writes, events }) => {
				const hash = spyOn(Bun.password, 'hash').mockRejectedValue(
					new Error('unchanged password must not hash'),
				);

				try {
					const item = await Item.findOrFail(1);

					await item.save();
					expect(writes).toEqual([]);
					expect(events).toEqual([]);
					expect(hooks).toEqual(['saving', 'updating', 'saved']);
					expect(hash).not.toHaveBeenCalled();
				} finally {
					hash.mockRestore();
				}
			},
			{
				observer: {
					saving: () => hooks.push('saving'),
					updating: () => hooks.push('updating'),
					updated: () => hooks.push('updated'),
					saved: () => hooks.push('saved'),
				},
			},
		);
	});
	test('JSON and binary mutations in place are detected without serialization side effects', async () => {
		await withDirty(async ({ Item, writes }) => {
			const item = await Item.findOrFail(1);

			item.get('meta').tags.push('b');
			item.get('blob')[0] = 9;
			expect(item.toArray().meta).toEqual({ tags: ['a', 'b'] });
			await item.save();
			const fresh = await Item.findOrFail(1);

			expect(fresh.get('meta')).toEqual({ tags: ['a', 'b'] });
			expect(fresh.get('blob')[0]).toBe(9);
			await item.save();
			expect(writes).toHaveLength(1);
		}, {});
	});
	test('observer edits before SQL are written and edits after SQL remain dirty', async () => {
		let after = true;

		await withDirty(
			async ({ Item, writes }) => {
				const item = await Item.findOrFail(1);

				await item.update({ qty: 12 });
				expect((await Item.findOrFail(1)).toObject()).toMatchObject({
					qty: 12,
					note: 'observer',
					title: 'original',
				});
				await item.save();
				expect((await Item.findOrFail(1)).get('title')).toBe('after observer');
				await item.save();
				expect(writes).toHaveLength(2);
			},
			{
				observer: {
					updating: (item) => item.mergeAttributes({ note: 'observer' }),
					updated: (item) => {
						if (after) {
							item.mergeAttributes({ title: 'after observer' });
							after = false;
						}
					},
				},
			},
		);
	});
	test('SQL and cast failures do not mark edits clean', async () => {
		await withDirty(async ({ Item }) => {
			const item = await Item.findOrFail(1);

			await expect(item.update({ qty: -1 })).rejects.toThrow();
			await item.update({ qty: 20 });
			const hash = spyOn(Bun.password, 'hash').mockRejectedValue(new Error('cast failure'));

			try {
				await expect(item.update({ password: 'plain' })).rejects.toThrow('cast failure');
			} finally {
				hash.mockRestore();
			}
			const replacement = await Bun.password.hash('replacement', { algorithm: 'bcrypt', cost: 4 });

			item.mergeAttributes({ password: replacement });
			await item.save();
			expect((await Item.findOrFail(1)).toObject()).toMatchObject({
				qty: 20,
				password: replacement,
			});
		}, {});
	});
	test('observer failure rolls back writes/events and the rebound model can retry', async () => {
		let fail = true;

		await withDirty(
			async ({ Item, db, events }) => {
				let item = await Item.findOrFail(1);

				await expect(
					db.transaction(async (tx) => {
						item = tx.model(definition).bind(item);
						await item.update({ title: 'retry' });
					}),
				).rejects.toThrow('observer failure');
				expect((await Item.findOrFail(1)).get('title')).toBe('original');
				expect(events).toEqual([]);
				fail = false;
				item = Item.bind(item);
				await item.save();
				expect((await Item.findOrFail(1)).get('title')).toBe('retry');
				expect(events).toHaveLength(1);
			},
			{
				observer: {
					saved: () => {
						if (fail) {
							throw new Error('observer failure');
						}
					},
				},
			},
		);
	});
	test('outer rollback unwinds repeated saves and successful nested savepoints', async () => {
		await withDirty(async ({ Item, db }) => {
			let item = await Item.findOrFail(1);

			await db.transaction(async (parent) => {
				item = parent.model(definition).bind(item);
				await item.update({ title: 'first' });
				let childItem!: Entity;

				await parent.transaction(async (child) => {
					childItem = child.model(definition).bind(item);
					await childItem.update({ qty: 12 });
				});
				// Branch entities are deliberate copies. Carry the child's intended row edits
				// back to the still-live parent entity before its next terminal write.
				item.mergeAttributes(childItem.toObject());
				await item.update({ title: 'final' });
				parent.requestRollback();
			});
			expect((await Item.findOrFail(1)).toObject()).toMatchObject({ title: 'original', qty: 10 });
			item = Item.bind(item);
			await item.save();
			expect((await Item.findOrFail(1)).toObject()).toMatchObject({ title: 'final', qty: 12 });
		});
	});
	test("savepoint rollback restores its baseline without undoing the parent's snapshot", async () => {
		await withDirty(async ({ Item, db, writes }) => {
			const source = await Item.findOrFail(1);

			await db.transaction(async (parent) => {
				const item = parent.model(definition).bind(source);

				await item.update({ title: 'parent' });
				let childItem!: Entity;

				await expect(
					parent.transaction(async (child) => {
						childItem = child.model(definition).bind(item);
						await childItem.update({ qty: 14 });
						throw new Error('child rollback');
					}),
				).rejects.toThrow('child rollback');
				expect((await parent.model(definition).findOrFail(1)).get('qty')).toBe(10);
				item.mergeAttributes(childItem.toObject());
				await item.save();
				expect(writes.at(-1)).not.toContain('"title" =');
			});
			expect((await Item.findOrFail(1)).toObject()).toMatchObject({ title: 'parent', qty: 14 });
		});
	});
	test('committed writes stay clean when deferred listener delivery fails', async () => {
		let fail = true;

		await withDirty(
			async ({ Item, db, writes }) => {
				let item = await Item.findOrFail(1);

				await expect(
					db.transaction(async (tx) => {
						item = tx.model(definition).bind(item);
						await item.update({ qty: 15 });
					}),
				).rejects.toMatchObject({
					code: 'DATABASE_POST_COMMIT_FAILED',
					data: 'committed',
					cause: { message: 'delivery failure' },
				});
				fail = false;
				item = Item.bind(item);
				await item.save();
				expect(writes).toHaveLength(1);
				expect((await Item.findOrFail(1)).get('qty')).toBe(15);
			},
			{
				listener: () => {
					if (fail) {
						throw new Error('delivery failure');
					}
				},
			},
		);
	});
	test('new instance insertion and rollback retry retain the insert contract', async () => {
		await withDirty(async ({ Item, db, writes }) => {
			let fresh = Item.newRecord({
				id: 2,
				title: 'new',
				qty: 1,
				meta: { tags: [] },
				password: '$2b$12$existing',
				note: null,
				blob: new Uint8Array([3]),
			});

			await expect(
				db.transaction(async (tx) => {
					fresh = tx.model(definition).bind(fresh);
					await fresh.save();
					throw new Error('rollback insert');
				}),
			).rejects.toThrow('rollback insert');
			expect(fresh.$exists).toBe(false);
			fresh = Item.bind(fresh);
			await fresh.save();
			expect(fresh.$exists).toBe(true);
			await fresh.save();
			expect(writes).toEqual([]);
			expect((await Item.findOrFail(2)).get('title')).toBe('new');
		});
	});
	test('direct atomic table writes remain independent of a loaded instance', async () => {
		await withDirty(async ({ Item, db }) => {
			const item = await Item.findOrFail(1);

			await db.execute({ text: 'UPDATE dirty_items SET qty = qty + 1 WHERE id = 1', params: [] });
			await item.update({ title: 'kept' });
			expect((await Item.findOrFail(1)).toObject()).toMatchObject({ title: 'kept', qty: 11 });
			const projected = Item.newFromTrustedRecord({ id: 1, title: 'kept' });

			await projected.update({ title: 'projection' });
			expect((await Item.findOrFail(1)).get('qty')).toBe(11);
		});
	});
});

test('dirty attributes, scoped fresh and replication are independent of persistence and do not clone hashes', async () => {
	await withDirty(async ({ Item, writes }) => {
		const item = await Item.findOrFail(1);

		expect(item.isDirty()).toBeFalse();
		expect(item.wasChanged()).toBeFalse();
		item.get('meta').tags.push('b');
		item.set('id', 99);
		expect(item.isDirty('title', 'meta')).toBeTrue();
		expect(item.isDirty('qty')).toBeFalse();
		const current = await item.fresh();

		expect(current?.id).toBe(1);
		expect(current?.get('meta').tags).toEqual(['a']);
		expect(item.id).toBe(99);
		const clone = item.replicate('qty');

		expect(clone.$exists).toBeFalse();
		expect(clone.toObject()).not.toHaveProperty('id');
		expect(clone.toObject()).not.toHaveProperty('password');
		expect(clone.toObject()).not.toHaveProperty('qty');
		expect(await clone.fresh()).toBeNull();
		expect(clone.isDirty('title')).toBeTrue();
		clone.get('meta').tags.push('c');
		expect(item.get('meta').tags).toEqual(['a', 'b']);
		item.set('id', 1);
		await item.save();
		expect(item.isDirty()).toBeFalse();
		expect(item.wasChanged('qty', 'meta')).toBeTrue();
		expect(item.wasChanged('title')).toBeFalse();
		item.set('title', 'pending');
		expect(item.wasChanged('title')).toBeFalse();
		await item.refresh();
		expect(item.wasChanged()).toBeFalse();
		expect(item.isDirty()).toBeFalse();
		await expect(item.touch()).rejects.toThrow('timestamps');
		expect(writes).toHaveLength(1);
		await item.increment('qty', 3);
		expect(item.get('qty')).toBe(13);
		expect(item.wasChanged('qty')).toBeTrue();
		expect(item.wasChanged('meta')).toBeFalse();
	});
});
test('roll back both dirty and previous write tracking after a failed transaction', async () => {
	await withDirty(async ({ Item, db }) => {
		let item = await Item.findOrFail(1);

		await expect(
			db.transaction(async (tx) => {
				item = tx.model(definition).bind(item);
				await item.update({ title: 'rollback' });
				expect(item.wasChanged('title')).toBeTrue();
				throw new Error('transaction rollback');
			}),
		).rejects.toThrow('transaction rollback');
		expect(item.wasChanged()).toBeFalse();
		expect(item.isDirty('title')).toBeTrue();
	});
});
