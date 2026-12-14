import { expect, test } from 'bun:test';

import { valueService } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { BaseRepository } from '@getstrata/core/database/baseRepository';
import {
	defineModel,
	defineRepository,
	type ModelObserver,
} from '@getstrata/core/database/definitions';
import { Model } from '@getstrata/core/database/model';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import type { TransactionSession } from '../../../src/core/database/transactionSession';
import { withBoundDatabase } from '../../helpers/boundRepositoryHarness';
import { createIsolatedPostgres, isolatedConnection } from '../../helpers/isolatedPostgres';

type Row = {
	id: number;
	code: string;
	title: string;
	admin: number;
	note: string | null;
};

class Entry extends Model<Row, 'id'> {}

const Observer = createServiceToken<ModelObserver<Entry>>('insert-recovery.observer');

const repository = defineRepository({
	name: 'insert_entries',
	table: defineTable<Row, 'id'>({
		name: 'insert_entries',
		primaryKey: 'id',
		columns: ['id', 'code', 'title', 'admin', 'note'],
	}),
	dependencies: [],
	create: (binding) => new BaseRepository(binding),
});

const definition = defineModel({
	name: 'InsertEntry',
	repository,
	dependencies: [],
	attributes: { fillable: ['code', 'title'], timestamps: false },
	observers: [Observer],
	construct: (state, binding) => new Entry(state, binding),
});

async function fixture(
	work: (db: DatabaseSession, native: SQL) => Promise<void>,
	creating?: (entry: Entry, native: SQL) => unknown,
) {
	const database = await createIsolatedPostgres('model_insert_recovery');

	const native = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

	try {
		await native.unsafe(
			'CREATE TABLE insert_entries(id SERIAL PRIMARY KEY, code TEXT NOT NULL UNIQUE, title TEXT NOT NULL UNIQUE, admin INTEGER NOT NULL DEFAULT 0, note TEXT)',
		);
		await withBoundDatabase(
			{
				definition: {
					default: 'main',
					connections: { main: isolatedConnection(database) },
					repositories: [repository],
					models: [definition],
				},
				services: [
					valueService(Observer, {
						creating: (entry: Entry) => creating?.(entry, native),
					}),
				],
			},
			(db) => work(db, native),
		);
	} finally {
		await native.close();
		await database.drop();
	}
}

test('first save persists explicit guarded attributes while newRecord, fill and create stay guarded', async () => {
	await fixture(async (db) => {
		const Item = db.model(definition);

		const explicit = Item.newRecord({
			code: 'explicit',
			title: 'explicit',
			admin: 99,
			note: 'untrusted',
		});

		expect(explicit.get('admin')).toBeUndefined();
		expect(explicit.get('note')).toBeUndefined();
		explicit.set('admin', 7).set('note', 'trusted');
		explicit.fill({ title: 'explicit filled', admin: 88, note: 'untrusted fill' });
		await explicit.save();
		expect(explicit.$exists).toBe(true);
		expect((await Item.findOrFail(explicit.id)).toObject()).toMatchObject({
			title: 'explicit filled',
			admin: 7,
			note: 'trusted',
		});
		await explicit.update({ title: 'updated', admin: 77, note: 'untrusted update' });
		expect((await Item.findOrFail(explicit.id)).toObject()).toMatchObject({
			title: 'updated',
			admin: 7,
			note: 'trusted',
		});
		const fromRecord = Item.newFromRecord(
			{ code: 'from-record', title: 'from-record', admin: 99 },
			false,
		);

		await fromRecord.save();
		expect(fromRecord.get('admin')).toBe(0);
		const assigned = Item.newRecord({ code: 'assigned', title: 'assigned', admin: 99 });

		await assigned.save();
		expect(assigned.get('admin')).toBe(0);
		const created = await Item.create({
			code: 'created',
			title: 'created',
			admin: 99,
			note: 'untrusted',
		});

		expect(created.get('admin')).toBe(0);
		expect(created.get('note')).toBeNull();
	});
});

test('creating observer assignments persist on first save', async () => {
	await fixture(
		async (db) => {
			const Item = db.model(definition);

			const entry = Item.newRecord({ code: 'observer', title: 'observer' });

			await entry.save();
			expect((await Item.findOrFail(entry.id)).get('admin')).toBe(42);
		},
		(entry) => entry.set('admin', 42),
	);
});

for (const method of ['firstOrCreate', 'updateOrCreate'] as const) {
	for (const transactional of [false, true]) {
		test(`${method} recovers a committed insert race ${transactional ? 'inside' : 'outside'} a transaction`, async () => {
			let winnerId: number | undefined;

			await fixture(
				async (db, native) => {
					const run = async (session: DatabaseSession | TransactionSession) => {
						const Item = session.model(definition);

						const entry = await Item[method]({ code: 'race' }, { title: 'candidate', admin: 99 });

						expect(winnerId).toBeNumber();
						expect(winnerId).toBe(entry.id);
						expect(entry.get('admin')).toBe(0);
						expect(entry.get('title')).toBe(method === 'updateOrCreate' ? 'candidate' : 'winner');
						// The returned model and session remain on the caller's live branch.
						await entry.update({ title: 'after recovery' });
						expect((await Item.findOrFail(entry.id)).get('title')).toBe('after recovery');
						expect(
							await session.execute<{ value: number }>({ text: 'SELECT 7 AS value', params: [] }),
						).toEqual([{ value: 7 }]);
					};

					if (transactional) {
						await db.transaction(run);
					} else {
						await run(db);
					}

					const rows = await native.unsafe('SELECT code, title FROM insert_entries');

					expect(rows).toEqual([{ code: 'race', title: 'after recovery' }]);
				},
				async (entry, native) => {
					if (entry.get('code') === 'race' && winnerId === undefined) {
						// creating runs after the miss and before this attempt's INSERT.
						const rows = await native.unsafe(
							'INSERT INTO insert_entries(code, title) VALUES($1, $2) RETURNING id',
							['race', 'winner'],
						);

						winnerId = Number(rows[0]?.id);
					}
				},
			);
		});
	}

	for (const transactional of [false, true]) {
		test(`${method} preserves unrelated insert errors ${transactional ? 'inside' : 'outside'} a transaction`, async () => {
			await fixture(async (db, native) => {
				await native.unsafe('INSERT INTO insert_entries(code, title) VALUES($1, $2)', [
					'occupied',
					'unique title',
				]);
				const run = async (session: DatabaseSession | TransactionSession) => {
					const Item = session.model(definition);

					await expect(
						Item[method]({ code: 'missing' }, { title: 'unique title' }),
					).rejects.toMatchObject({ code: 'DATABASE_UNIQUE_CONSTRAINT' });
					expect(await Item.where({ code: 'missing' }).first()).toBeNull();
					await expect(Item[method]({ code: 'no-title' })).rejects.toMatchObject({
						code: 'DATABASE_NOT_NULL_CONSTRAINT',
					});
					const next = await Item.create({ code: 'next', title: 'next' });

					expect(next.get('code')).toBe('next');
				};

				if (transactional) {
					await db.transaction(run);
				} else {
					await run(db);
				}

				expect(await native.unsafe('SELECT code FROM insert_entries ORDER BY id')).toEqual([
					{ code: 'occupied' },
					{ code: 'next' },
				]);
			});
		});
	}
}

test('a successful race-safe insert keeps parent rollback restoration and can be saved again', async () => {
	await fixture(async (db, native) => {
		let entry!: Entry;

		await db.transaction(async (tx) => {
			entry = await tx.model(definition).firstOrCreate({ code: 'rollback' }, { title: 'rollback' });
			expect(entry.$exists).toBe(true);
			tx.requestRollback();
		});
		expect(await native.unsafe('SELECT id FROM insert_entries')).toEqual([]);
		expect(entry.$exists).toBe(false);
		const rebound = db.model(definition).bind(entry);

		rebound.set('admin', 5);
		await rebound.save();
		expect(rebound.$exists).toBe(true);
		expect((await db.model(definition).findOrFail(rebound.id)).get('admin')).toBe(5);
	});
});
