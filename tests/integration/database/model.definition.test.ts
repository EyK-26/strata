import { describe, expect, test } from 'bun:test';

import { createDatabaseBindings } from '#core/database/bindings';
import { defineModel, field } from '#core/database/model';
import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { createApplication } from '#core/runtime/application';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';
import {
	createIsolatedPostgres,
	createIsolatedPostgresDatabases,
	isolatedConnection,
	type IsolatedPostgres,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
	UNOPENED_POSTGRES,
	withIsolatedPostgresSetup,
} from '../../helpers/isolatedPostgres';

type Row = { sku: string; title: string };

const table = defineTable<Row, 'sku'>({
	name: 'definition_products',
	primaryKey: 'sku',
	columns: ['sku', 'title'],
	notNull: ['sku', 'title'],
});

class Product extends defineModel({
	table: 'definition_products',
	fields: { sku: field.string(), title: field.string() },
	primaryKey: 'sku',
}) {
	static $fillable = ['sku', 'title'];
	static $timestamps = false;

	label() {
		return this.get('title');
	}
}

const config = {
	default: 'main',
	connections: { main: UNOPENED_POSTGRES },

	models: [Product],
};

/** An application on its own PostgreSQL database; stopping the application drops it. */
async function isolatedApplication(supplied?: IsolatedPostgres) {
	const database = supplied ?? (await createIsolatedPostgres('b1_modeldef'));

	const app = createApplication({
		providers: [isolatedPostgresProvider(database)],
		services: createDatabaseBindings({
			...config,
			connections: { main: isolatedConnection(database) },
		}),
	});

	return { app, database };
}

async function schema(db: DatabaseSession) {
	await db.execute({
		text: 'CREATE TABLE definition_products (sku TEXT PRIMARY KEY, title TEXT NOT NULL)',
		params: [],
	});
}

describe('table-backed model declarations', () => {
	test('registration builds no record before a live facade is selected', async () => {
		let constructors = 0;

		class Featured extends Product {
			#feature = 'featured';
			constructor(...args: ConstructorParameters<typeof Product>) {
				super(...args);
				constructors++;
			}
			feature() {
				return this.#feature;
			}
		}

		expect(constructors).toBe(0);
		await withIsolatedBoundDatabase(
			'b1_modeldef',
			{ definition: { ...config, models: [Product, Featured] } },
			async (db) => {
				const model = db.model(Product);

				expect(model.definition.table).toEqual(table);
				expect(db.model(Product)).toBe(model);
				expect(db.model(Featured)).not.toBe(model);
				expect(constructors).toBe(0);
				expect(db.model(Featured).newRecord({ title: 'feature' }).feature()).toBe('featured');
				expect(constructors).toBe(1);
			},
		);
	});
	test('preserves concrete models, non-id primary keys and explicit transaction rollback', async () => {
		const { app, database } = await isolatedApplication();

		await startIsolatedPostgresApplication(app, [database]);
		try {
			await app.run(async (scope) => {
				const db = scope.resolve(DATABASE_SESSION_TOKEN);

				await schema(db);
				const saved = await db.model(Product).create({ sku: 'first', title: 'book' });

				expect(saved).toBeInstanceOf(Product);
				expect(saved.id).toBe('first');
				expect(saved.label()).toBe('book');
			});
			await expect(
				app.run((scope) =>
					scope.resolve(DATABASE_SESSION_TOKEN).transaction(async (tx) => {
						await tx.model(Product).create({ sku: 'rollback', title: 'rollback' });
						throw new Error('abort');
					}),
				),
			).rejects.toThrow('abort');
			await app.run(async (scope) => {
				const model = scope.resolve(DATABASE_SESSION_TOKEN).model(Product);

				expect(await model.find('rollback')).toBeNull();
				expect((await model.findOrFail('first')).label()).toBe('book');
			});
		} finally {
			await app.stop();
		}
	});
	test('the same definitions follow concurrent explicit application connections', async () => {
		const databases = await createIsolatedPostgresDatabases(['b1_modeldef', 'b1_modeldef']);

		await withIsolatedPostgresSetup(databases, async () => {
			const apps = await Promise.all(databases.map((database) => isolatedApplication(database)));

			try {
				await Promise.all(
					apps.map(({ app, database }) => startIsolatedPostgresApplication(app, [database])),
				);
				const results = await Promise.all(
					apps.map(({ app }, index) =>
						app.run(async (scope) => {
							const db = scope.resolve(DATABASE_SESSION_TOKEN);

							await schema(db);
							await db
								.model(Product)
								.create({ sku: 'shared', title: index === 0 ? 'first tenant' : 'second tenant' });

							if (index === 0) {
								await Bun.sleep(5);
							}

							return (await db.model(Product).findOrFail('shared')).get('title');
						}),
					),
				);

				expect(results).toEqual(['first tenant', 'second tenant']);
			} finally {
				await Promise.all(apps.map(({ app }) => app.stop()));
			}
		});
	});
	test('custom model constructors are selected by exact immutable definitions', async () => {
		class CustomProduct extends Product {
			#label = 'custom';
			override label() {
				return this.#label;
			}
		}

		await withIsolatedBoundDatabase(
			'b1_modeldef',
			{ definition: { ...config, models: [Product, CustomProduct] } },
			async (db) => {
				const custom = db.model(CustomProduct);

				const plain = db.model(Product);

				expect(custom.newRecord({}).label()).toBe('custom');
				expect(plain.newRecord({ title: 'plain' }).label()).toBe('plain');
				expect(custom.definition.table).toEqual(plain.definition.table);
				expect(custom).not.toBe(plain);
				expect(db.model(CustomProduct)).toBe(custom);
			},
		);
	});
	test('an unregistered class is refused before any record is built', async () => {
		class Missing extends Product {}

		await withIsolatedBoundDatabase('b1_modeldef', { definition: config }, async (db) => {
			expect(() => db.model(Missing)).toThrow();
			expect(db.model(Product).definition.table).toEqual(table);
		});
	});
});
