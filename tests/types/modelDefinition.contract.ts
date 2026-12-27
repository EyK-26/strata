import { defineModel, field } from '#core/database/modelAuthoring';
/** Compiled against source and packed declarations; not executed. */
import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';

class Product extends defineModel({
	table: 'products',
	fields: { sku: field.string(), price: field.number() },
	primaryKey: 'sku',
}) {
	static $guarded = [];

	price(): number {
		return this.get('price');
	}
}

class FeaturedProduct extends Product {
	featured() {
		return true;
	}
}

export async function declarativeModelContracts(database: DatabaseSession) {
	const products = database.model(Product);

	const featuredProducts = database.model(FeaturedProduct);

	const product: Product = await products.findOrFail('sku');

	const sku: string = product.id;

	const price: number = product.toObject().price;

	const featured: FeaturedProduct = await featuredProducts.create({ sku, price });

	featured.featured();
	// @ts-expect-error The declared primary key is a string.
	const id: number = product.id;

	// @ts-expect-error Unknown attributes are rejected.
	product.get('missing');
	// @ts-expect-error Table columns must belong to the record.
	defineTable<{ sku: string }, 'sku'>({ name: 'bad', primaryKey: 'sku', columns: ['missing'] });
	void id;
}
