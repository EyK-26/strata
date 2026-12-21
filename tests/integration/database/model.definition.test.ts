import { describe, expect, test } from 'bun:test';

import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { defineModel, type ModelDefinition } from '@getstrata/core/database/definitions';
import { Model } from '@getstrata/core/database/model';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { createApplication } from '@getstrata/core/runtime/application';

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
});

class Product extends Model<Row, 'sku'> {
	label() {
		return this.get('title');
	}
}

const ProductDefinition = defineModel({
	name: 'Product',
	table,
	dependencies: [],
	attributes: { fillable: ['sku', 'title'], timestamps: false },
	construct: (state, binding) => new Product(state, binding),
});

const config = {
	default: 'main',
	connections: { main: UNOPENED_POSTGRES },

	models: [ProductDefinition],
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
	test('immutable definitions do not construct entities before a live facade is selected', async () => {
		let constructors = 0;

		class Featured extends Product {
			#feature = 'featured';
			feature() {
				return this.#feature;
			}
		}

		const FeaturedDefinition = defineModel({
			name: 'Featured',
			table,
			dependencies: [],
			attributes: { fillable: ['title'] },
			construct: (state, binding) => {
				constructors++;

				return new Featured(state, binding);
			},
		});

		expect(constructors).toBe(0);
		expect(Object.isFrozen(FeaturedDefinition)).toBe(true);
		await withIsolatedBoundDatabase(
			'b1_modeldef',
			{ definition: { ...config, models: [ProductDefinition, FeaturedDefinition] } },
			async (db) => {
				const model = db.model(ProductDefinition);

				expect(model.definition.table).toEqual(table);
				expect(db.model(ProductDefinition)).toBe(model);
				expect(db.model(FeaturedDefinition)).not.toBe(model);
				expect(constructors).toBe(0);
				expect(db.model(FeaturedDefinition).newRecord({ title: 'feature' }).feature()).toBe(
					'featured',
				);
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
				const saved = await db.model(ProductDefinition).create({ sku: 'first', title: 'book' });

				expect(saved).toBeInstanceOf(Product);
				expect(saved.id).toBe('first');
				expect(saved.label()).toBe('book');
			});
			await expect(
				app.run((scope) =>
					scope.resolve(DATABASE_SESSION_TOKEN).transaction(async (tx) => {
						await tx.model(ProductDefinition).create({ sku: 'rollback', title: 'rollback' });
						throw new Error('abort');
					}),
				),
			).rejects.toThrow('abort');
			await app.run(async (scope) => {
				const model = scope.resolve(DATABASE_SESSION_TOKEN).model(ProductDefinition);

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
								.model(ProductDefinition)
								.create({ sku: 'shared', title: index === 0 ? 'first tenant' : 'second tenant' });

							if (index === 0) {
								await Bun.sleep(5);
							}

							return (await db.model(ProductDefinition).findOrFail('shared')).get('title');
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

		const customModel = defineModel({
			name: 'CustomProduct',
			table,
			dependencies: [],
			attributes: {},
			construct: (state, binding) => new CustomProduct(state, binding),
		});

		await withIsolatedBoundDatabase(
			'b1_modeldef',
			{ definition: { ...config, models: [ProductDefinition, customModel] } },
			async (db) => {
				const custom = db.model(customModel);

				const plain = db.model(ProductDefinition);

				expect(custom.newRecord({}).label()).toBe('custom');
				expect(plain.newRecord({ title: 'plain' }).label()).toBe('plain');
				expect(custom.definition.table).toEqual(plain.definition.table);
				expect(custom).not.toBe(plain);
				expect(db.model(customModel)).toBe(custom);
			},
		);
	});
	test('all names and morph aliases are prepared before relation construction', async () => {
		const child = defineModel({
			name: 'DefinitionChild',
			aliases: ['definition-child'],
			table,
			dependencies: [],
			attributes: {},
			construct: (state, binding) => new Product(state, binding),
		});

		class Parent extends Product {
			children() {
				return this.hasMany('definition-child', 'sku', 'sku');
			}
		}

		const parent = defineModel({
			name: 'DefinitionParent',
			table,
			dependencies: [],
			attributes: { fillable: ['sku', 'title'] },
			construct: (state, binding) => new Parent(state, binding),
		});

		await withIsolatedBoundDatabase(
			'b1_modeldef',
			{ definition: { ...config, models: [parent, child] } },
			async (db) => {
				expect(db.model(parent).newRecord({ sku: 'parent', title: 'parent' }).children().kind).toBe(
					'hasMany',
				);
				expect(db.model(parent)).toBe(db.model(parent));
			},
		);
	});
	test('duplicate aliases fail before entity constructors and pool startup', () => {
		let constructors = 0;

		const make = (name: string) =>
			defineModel({
				name,
				aliases: ['duplicate'],
				table,
				dependencies: [],
				attributes: {},
				construct: (state, binding) => {
					constructors++;

					return new Product(state, binding);
				},
			});

		expect(() => createDatabaseBindings({ ...config, models: [make('one'), make('two')] })).toThrow(
			'Duplicate model alias',
		);
		expect(constructors).toBe(0);
	});
	test('unregistered definitions reject before constructing a model', async () => {
		const missing: ModelDefinition<Row, 'sku', Product> = defineModel({
			name: 'Missing',
			table,
			dependencies: [],
			attributes: {},
			construct: (state, binding) => new Product(state, binding),
		});

		await withIsolatedBoundDatabase('b1_modeldef', { definition: config }, async (db) => {
			expect(() => db.model(missing)).toThrow();
			expect(db.model(ProductDefinition).definition.table).toEqual(table);
		});
	});
});
