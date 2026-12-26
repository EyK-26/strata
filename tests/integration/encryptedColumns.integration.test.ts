/** Encrypted columns through models on PostgreSQL: the stored form, what reads back, refusals. */
import { expect, test } from 'bun:test';

import { SimpleCache } from '#core/cache/simpleCache';
import { SimpleCacheStore } from '#core/cache/simpleCacheStore';
import type { CommandScope } from '#core/contracts/application';
import { createFieldEncryptionKeyring } from '#core/crypto/fieldEncryption';
import { createDatabaseBindings } from '#core/database/bindings';
import { defineModel, encrypted, field, modelTable, op } from '#core/database/model';
import { defineTable } from '#core/database/table';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { createApplication } from '#core/runtime/application';
import { stringifyForStorage } from '#core/runtime/storedValues';

import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';

class Visit extends defineModel({
	table: 'visits',
	fields: { id: field.number(), customer_id: field.number(), note: encrypted() },
}) {
	static $guarded: string[] = [];
}

class Customer extends defineModel({
	table: 'customers',
	fields: {
		id: field.number(),
		name: field.string(),
		passport: encrypted({ lookup: 'passport_lookup' }).nullable(),
		licence: encrypted().nullable(),
	},
}) {
	static $guarded: string[] = [];

	visits() {
		return this.hasMany(Visit, 'customer_id');
	}

	shops() {
		return this.belongsToMany(Shop, 'memberships', 'customer_id', 'shop_id');
	}
}

/** No encrypted column of its own, and a relation to a model that has one. */
class Shop extends defineModel({
	table: 'shops',
	fields: { id: field.number(), name: field.string() },
}) {
	static $guarded: string[] = [];

	visits() {
		return this.hasMany(Visit, 'customer_id');
	}
}

/** The pivot of `Customer` and `Shop`, with an encrypted column of its own. */
class Membership extends defineModel({
	table: 'memberships',
	fields: {
		id: field.number(),
		customer_id: field.number(),
		shop_id: field.number(),
		card: encrypted({ lookup: 'card_lookup' }),
	},
}) {}

const keyring = createFieldEncryptionKeyring({
	activeKeyId: 'first',
	encryptionKeys: { first: Buffer.alloc(32, 17) },
	lookupKey: Buffer.alloc(32, 51),
});

async function withCustomers(work: (scope: CommandScope) => Promise<void>) {
	await withIsolatedPostgres(async (database) => {
		const app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				default: 'main',
				models: [Customer, Visit, Shop, Membership],
				connections: { main: isolatedConnection(database) },
				fieldKeys: () => keyring,
			}),
		});

		await app.start();

		try {
			await app.run({ kind: 'command' }, async (scope) => {
				const db = scope.resolve(DATABASE_SESSION_TOKEN);

				for (const text of [
					'CREATE TABLE customers (id SERIAL PRIMARY KEY, name TEXT NOT NULL, passport TEXT, passport_lookup TEXT UNIQUE, licence TEXT)',
					'CREATE TABLE visits (id SERIAL PRIMARY KEY, customer_id INTEGER NOT NULL, note TEXT NOT NULL)',
					'CREATE TABLE shops (id SERIAL PRIMARY KEY, name TEXT NOT NULL)',
					'CREATE TABLE memberships (id SERIAL PRIMARY KEY, customer_id INTEGER NOT NULL, shop_id INTEGER NOT NULL, card TEXT, card_lookup TEXT)',
				]) {
					await db.execute({ text, params: [] });
				}

				await work(scope);
			});
		} finally {
			await app.stop();
		}
	}, 'encrypted');
}

async function stored(scope: CommandScope, table: string) {
	return await scope.resolve(DATABASE_SESSION_TOKEN).execute<Record<string, string | null>>({
		text: `SELECT * FROM ${table} ORDER BY id`,
		params: [],
	});
}

test('a model writes ciphertext and reads plaintext, through every read it offers', async () => {
	await withCustomers(async (scope) => {
		const db = scope.resolve(DATABASE_SESSION_TOKEN);

		const customers = db.model(Customer);

		const created = await customers.create({ name: 'Ada', passport: 'P-100', licence: null });

		await db.model(Visit).create({ customer_id: created.get('id'), note: 'first visit' });

		expect(created.get('passport')).toBe('P-100');
		const [row] = await stored(scope, 'customers');

		expect(row?.passport).toStartWith('enc:v2:first:');
		expect(row?.passport_lookup).toMatch(/^[0-9a-f]{64}$/);
		expect(row?.licence).toBeNull();
		expect((await stored(scope, 'visits'))[0]?.note).toStartWith('enc:v2:');

		const found = await customers.query().with('visits').where({ passport: 'P-100' }).first();

		expect(found?.get('passport')).toBe('P-100');
		expect(JSON.parse(JSON.stringify(found))).toEqual({
			id: created.get('id'),
			name: 'Ada',
			passport: 'P-100',
			licence: null,
			visits: [{ id: 1, customer_id: created.get('id'), note: 'first visit' }],
		});
		expect(await customers.query().pluck('passport')).toEqual(['P-100']);
		expect((await customers.query().select('passport').get())[0]?.passport).toBe('P-100');
		expect(await customers.query().where({ passport: 'P-999' }).count()).toBe(0);
		expect(
			await customers
				.query()
				.where({ passport: op({ in: ['P-999', 'P-100'] }) })
				.count(),
		).toBe(1);
		expect(
			await customers.query().where({ name: 'Nobody' }).orWhere({ passport: 'P-100' }).count(),
		).toBe(1);
		expect(await customers.query().where({ licence: null }).count()).toBe(1);

		await found?.set('passport', 'P-200').save();
		expect((await customers.query().where({ passport: 'P-200' }).first())?.get('name')).toBe('Ada');
		await customers.query().where({ passport: 'P-200' }).update({ licence: 'L-1' });
		expect((await stored(scope, 'customers'))[0]?.licence).toStartWith('enc:v2:');

		// Rows handed back by a write are opened like rows that are read.
		const returned = await db
			.table(modelTable(Customer))
			.where({ passport: 'P-200' })
			.updateReturning({ name: 'Ada' }, 'id', 'licence');

		expect(returned).toEqual([{ id: created.get('id'), licence: 'L-1' }]);

		await db
			.table(modelTable(Customer))
			.upsert({ name: 'Grace', passport: 'P-200' }, ['passport'], ['name']);
		expect(await customers.query().count()).toBe(1);
		expect((await customers.query().first())?.get('name')).toBe('Grace');
	});
});

test('what a query cannot answer from a lookup is refused', async () => {
	await withCustomers(async (scope) => {
		const db = scope.resolve(DATABASE_SESSION_TOKEN);

		const query = () => db.model(Customer).query();

		for (const [read, message] of [
			[
				() =>
					query()
						.where({ passport: op({ ilike: 'p%' }) })
						.get(),
				'compare',
			],
			[
				() =>
					query()
						.where({ passport: op({ ne: 'P-100' }) })
						.get(),
				'compare',
			],
			[() => query().orderBy({ passport: 'asc' }).get(), 'sort by'],
			[() => query().groupBy('passport').get(), 'group by'],
			[() => query().where({ licence: 'L-1' }).get(), 'has no lookup column'],
			[
				() =>
					db
						.model(Visit)
						.query()
						.join('visits.customer_id', 'customers.id')
						.where({ 'customers.passport': 'P-100' } as never)
						.get(),
				'reach through a join',
			],
		] as const) {
			await expect((async () => await read())(), message).rejects.toThrow(message);
		}

		await expect(
			db.table(modelTable(Customer)).upsert({ name: 'A', licence: 'L' }, ['licence'], ['name']),
		).rejects.toThrow('upsert on');
		expect(
			await db
				.table(modelTable(Visit))
				.join('visits.customer_id', 'customers.id')
				.select(['id', 'note'])
				.get(),
		).toEqual([]);
		await expect(
			(async () =>
				await db
					.model(Visit)
					.query()
					.join('visits.customer_id', 'customers.id')
					.select('customers.passport' as never)
					.get())(),
		).rejects.toThrow();
		expect(() =>
			db.table(
				defineTable<{ id: number; note: string }, 'id'>({
					name: 'others',
					primaryKey: 'id',
					columns: ['id', 'note'],
					encrypted: { note: {} },
				}),
			),
		).toThrow('no registered model does');
	});
});

test('values attached through a pivot are sealed like any other write to its table', async () => {
	await withCustomers(async (scope) => {
		const db = scope.resolve(DATABASE_SESSION_TOKEN);

		const customers = db.model(Customer);

		const customer = await customers.create({ name: 'Ada' });

		for (const name of ['Corner', 'Market', 'Stall']) {
			await db.model(Shop).create({ name });
		}

		const shops = () => customer.shops().withPivotValues({ card: 'C-1' });

		await shops().attach([1]);
		await shops().toggle([2]);
		await shops().syncWithoutDetaching([3]);

		const rows = await stored(scope, 'memberships');

		expect(rows).toHaveLength(3);
		expect(new Set(rows.map((row) => row.card)).size).toBe(3);

		for (const row of rows) {
			expect(row.card).toStartWith('enc:v2:first:');
			expect(row.card_lookup).toBe(keyring.lookup('C-1', 'memberships.card'));
		}

		expect((await db.model(Membership).query().where({ card: 'C-1' }).get()).length).toBe(3);
		expect((await customer.shops().get()).length).toBe(3);
	});
});

test('a relation aggregate over an encrypted column is refused like any other', async () => {
	await withCustomers(async (scope) => {
		const customers = scope.resolve(DATABASE_SESSION_TOKEN).model(Customer);

		for (const aggregate of [
			() => customers.query().withSum('visits', 'note'),
			() => customers.query().withAvg('visits', 'note'),
		]) {
			expect(aggregate).toThrow('visits.note is encrypted, so no query can aggregate it.');
		}
	});
});

test('a value moved to another column or row without its key is named by table, column and row', async () => {
	await withCustomers(async (scope) => {
		const db = scope.resolve(DATABASE_SESSION_TOKEN);

		const customers = db.model(Customer);

		await customers.create({ name: 'Ada', passport: 'P-100' });
		await db.execute({ text: 'UPDATE customers SET licence = passport', params: [] });

		const failure = await customers
			.query()
			.first()
			.then(
				() => '',
				(error: Error) => `${error.message} ${String(error.cause)}`,
			);

		expect(failure).toContain('customers.licence of row 1');
		expect(failure).not.toContain('P-100');
		expect(failure).not.toContain('enc:v2:');

		await db.execute({ text: "UPDATE customers SET licence = 'L-1'", params: [] });
		await expect(customers.query().select('licence').get()).rejects.toThrow(
			'customers.licence of row 1 is not encrypted',
		);
	});
});

test('a model with encrypted columns cannot be cached or stored whole', async () => {
	await withCustomers(async (scope) => {
		const customers = scope.resolve(DATABASE_SESSION_TOKEN).model(Customer);

		const customer = await customers.create({ name: 'Ada', passport: 'P-100' });

		const store = new SimpleCacheStore(new SimpleCache());

		await expect(store.set('customer', { rows: [customer] })).rejects.toThrow(
			'cannot go into the cache',
		);
		expect(() => stringifyForStorage({ customer }, 'the outbox')).toThrow(
			'cannot go into the outbox',
		);
		// Only containers are looked into.
		expect(stringifyForStorage({ at: new Date(0) }, 'the outbox')).toContain('1970');

		for (const value of [new Set([customer]), new Map([['a', customer]]), [{ customer }]]) {
			expect(() => stringifyForStorage(value, 'the outbox')).toThrow('cannot go into the outbox');
		}

		// A loaded relation is looked into as well.
		const visit = await scope
			.resolve(DATABASE_SESSION_TOKEN)
			.model(Visit)
			.create({
				customer_id: customer.get('id'),
				note: 'n',
			});

		const loaded = await customers.query().with('visits').first();

		expect(() => stringifyForStorage(loaded, 'the outbox')).toThrow('cannot go into the outbox');
		expect(() => stringifyForStorage(visit, 'the outbox')).toThrow('cannot go into the outbox');
		const shops = scope.resolve(DATABASE_SESSION_TOKEN).model(Shop);

		await shops.create({ name: 'Corner' });
		const bare = await shops.query().first();

		expect(stringifyForStorage(bare, 'the outbox')).toContain('Corner');
		const stocked = await shops.query().with('visits').first();

		expect(() => stringifyForStorage(stocked, 'the outbox')).toThrow('cannot go into the outbox');
		// The values an author picks are theirs to store.
		await store.set('name', { id: customer.get('id'), name: customer.get('name') });
		expect(stringifyForStorage({ id: 1 }, 'the outbox')).toBe('{"id":1}');
	});
});

test('an encrypted column without a keyring refuses to start', async () => {
	await withIsolatedPostgres(async (database) => {
		const app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				default: 'main',
				models: [Visit],
				connections: { main: isolatedConnection(database) },
			}),
		});

		await expect(app.start()).rejects.toMatchObject({
			message: expect.stringContaining('KMS_ENCRYPTION_KEYRING'),
		});
	}, 'encrypted_keys');
});

test('two models that declare one column differently are refused at start', async () => {
	class Archive extends defineModel({
		table: 'customers',
		fields: { id: field.number(), passport: encrypted().nullable() },
	}) {}

	await withIsolatedPostgres(async (database) => {
		const app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				default: 'main',
				models: [Customer, Archive],
				connections: { main: isolatedConnection(database) },
				fieldKeys: () => keyring,
			}),
		});

		await expect(app.start()).rejects.toMatchObject({
			message: expect.stringContaining(
				'Models Customer and Archive declare customers.passport differently',
			),
		});
	}, 'encrypted_models');
});
