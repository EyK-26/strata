import { expect, test } from 'bun:test';

import { type BoundModel, defineModel } from '@getstrata/core/database/definitions';
import { Model, op } from '@getstrata/core/database/model';
import { defineTable } from '@getstrata/core/database/table';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

type Row = {
	id: number;
	tenant_id: number;
	title: string;
	price: number;
	active: boolean;
	meta: { tags: string[] };
	note: string | null;
};

const table = defineTable<Row, 'id'>({
	name: 'projection_products',
	primaryKey: 'id',
	columns: ['id', 'tenant_id', 'title', 'price', 'active', 'meta', 'note'],
});

class ProductEntity extends Model<Row, 'id'> {
	label() {
		return this.get('title');
	}
}

class FeaturedEntity extends ProductEntity {
	featured() {
		return true;
	}
}

const ProductDefinition = defineModel({
	name: 'Product',
	table,
	dependencies: [],
	attributes: { timestamps: false, guarded: [], casts: { active: 'boolean', meta: 'json' } },
	scopes: [(query) => query.where({ tenant_id: 1 })],
	construct: (state, binding) => new ProductEntity(state, binding),
});

const FeaturedDefinition = defineModel({
	name: 'Featured',
	table,
	dependencies: [],
	attributes: { timestamps: false, guarded: [], casts: { active: 'boolean', meta: 'json' } },
	scopes: [(query) => query.where({ tenant_id: 1 })],
	construct: (state, binding) => new FeaturedEntity(state, binding),
});

async function fixture(
	work: (
		Product: BoundModel<Row, 'id', ProductEntity>,
		Featured: BoundModel<Row, 'id', FeaturedEntity>,
		selects: string[],
	) => Promise<void>,
) {
	const selects: string[] = [];

	await withIsolatedBoundDatabase(
		'b1_projections',
		{
			definition: {
				default: 'main',

				models: [ProductDefinition, FeaturedDefinition],
			},
			observe: (statement) => {
				if (statement.text.startsWith('SELECT')) {
					selects.push(statement.text);
				}
			},
		},
		async (db) => {
			await db.execute({
				text: 'CREATE TABLE projection_products(id SERIAL PRIMARY KEY,tenant_id INTEGER DEFAULT 1,title TEXT NOT NULL,price INTEGER DEFAULT 10,active BOOLEAN DEFAULT TRUE,meta JSONB DEFAULT \'{"tags":[]}\',note TEXT)',
				params: [],
			});
			await db.execute({
				text: "INSERT INTO projection_products VALUES(1,1,'one',10,TRUE,'{\"tags\":[\"first\"]}',null),(2,1,'two',20,FALSE,'{\"tags\":[]}',null),(3,2,'other',30,TRUE,'{\"tags\":[]}',null)",
				params: [],
			});
			await db.execute({
				text: "SELECT setval(pg_get_serial_sequence('projection_products', 'id'), 3)",
				params: [],
			});
			selects.length = 0;
			await work(db.model(ProductDefinition), db.model(FeaturedDefinition), selects);
		},
	);
}

test('projection keeps tenant scopes and boolean/JSON casts but exposes no omitted fields or model methods', async () => {
	await fixture(async (Product, Featured, selects) => {
		const projection = Product.query().orderBy({ id: 'asc' }).select('title', 'active', 'meta');

		const first = await projection.first();

		expect(first).toEqual({ title: 'one', active: true, meta: { tags: ['first'] } });
		expect(first).not.toHaveProperty('id');
		expect(first).not.toHaveProperty('save');
		const rows = await projection.get();

		expect(rows).toHaveLength(2);
		expect(rows[1]).toEqual({ title: 'two', active: false, meta: { tags: [] } });
		expect(selects).toHaveLength(2);
		expect(selects[0]).not.toContain('"price"');
		expect(selects[0]).toContain('"tenant_id"');
		// Normal reads retain concrete subclass methods, unrelated to the projection.
		const featured = await Featured.findOrFail(1);

		expect(featured.featured()).toBe(true);
		expect(featured.label()).toBe('one');
	});
});

test('model projections capture the builder before its query window changes', async () => {
	await fixture(async (Product) => {
		const source = Product.where({ id: 1 });

		const projection = source.select('title');

		source.limit(0);

		expect(await projection.get()).toEqual([{ title: 'one' }]);
		expect(await projection.first()).toEqual({ title: 'one' });
		expect(await source.get()).toEqual([]);
	});
});

test('projections return null/empty for missing rows and reject empty or unknown columns at runtime', async () => {
	await fixture(async (Product) => {
		expect(await Product.where({ id: 99 }).select('title').first()).toBeNull();
		expect(await Product.where({ id: 99 }).select('title').get()).toEqual([]);
	});
	await expect(
		fixture(async (Product) => {
			await Product.query().select().get();
		}),
	).rejects.toThrow('at least one column');
	await expect(
		fixture(async (Product) => {
			await Product.query()
				.select('missing' as never)
				.get();
		}),
	).rejects.toThrow('Unknown projection column');
});

test('typed nested filters and explicit dynamic qualified filters preserve scope containment', async () => {
	await fixture(async (Product, _Featured, _selects) => {
		const rows = await Product.query()
			.where((builder) =>
				builder
					.where({ price: op({ gte: 10 }) })
					.orWhereGroup((nested) => nested.where({ title: 'other' })),
			)
			.select('title')
			.get();

		expect(rows).toEqual([{ title: 'one' }, { title: 'two' }]);
		expect(
			await Product.query()
				.whereDynamic({ 'projection_products.title': 'one' })
				.select('price')
				.first(),
		).toEqual({ price: 10 });
	});
});

test('omitted generated/default/nullable columns and trusted partial hydration keep existing write behavior', async () => {
	await fixture(async (Product, _Featured, _selects) => {
		const created = await Product.create({ title: 'defaults', note: null });

		expect(created.id).toBeNumber();
		expect(created.get('price')).toBe(10);
		expect(created.get('active')).toBe(true);
		const trusted = Product.newFromTrustedRecord({ id: created.id, title: 'partial' });

		expect(Object.keys(trusted.toObject())).toEqual(['id', 'title']);
		expect(trusted.get('title')).toBe('partial');
		// Dirty-write regression: a trusted partial record updates only explicitly changed attributes.
		await trusted.update({ title: 'updated' });
		expect((await Product.findOrFail(created.id)).get('price')).toBe(10);
	});
});
