import { expect, test } from 'bun:test';

import { Model } from '../../../src/core/database/model';
import { defineModel, field } from '../../../src/core/database/modelAuthoring';
import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

class Product extends defineModel({
	name: 'SimpleProduct',
	table: 'simple_products',
	primaryKey: 'sku',
	fields: { sku: field.string(), title: field.string(), secret: field.string() },
}) {
	static $fillable = ['sku', 'title'];
	static $hidden = ['secret'];
	static $timestamps = false;
}

test('ordinary declarations use canonical entities with explicit session and transaction ownership', async () => {
	await withIsolatedBoundDatabase(
		'b1_createmodel',
		{
			definition: {
				models: [Product],
			},
		},
		async (db) => {
			await db.execute({
				text: "CREATE TABLE simple_products (sku TEXT PRIMARY KEY, title TEXT, secret TEXT DEFAULT 'server')",
				params: [],
			});
			const model = db.model(Product);

			await expect(
				model.create({ sku: 'one', title: 'First', secret: 'injected' }),
			).rejects.toThrow('Cannot assign "secret" to SimpleProduct');
			const saved = await model.create({ sku: 'one', title: 'First' });

			expect(saved).toBeInstanceOf(Model);
			const key: string = saved.id;

			expect(key).toBe('one');
			expect(saved.get('secret')).toBe('server');
			expect(saved.toJSON()).not.toHaveProperty('secret');
			await expect(
				db.transaction(async (tx) => {
					await tx.model(Product).create({ sku: 'rolled-back', title: 'discarded' });
					throw new Error('abort');
				}),
			).rejects.toThrow('abort');
			expect(await model.find('rolled-back')).toBeNull();
			await saved.update({ title: 'Updated' });
			expect((await model.findOrFail('one')).get('title')).toBe('Updated');
			const checkTypes = () => {
				// @ts-expect-error The primary key remains a string.
				model.find(123);
				// @ts-expect-error Attributes remain checked against the row.
				model.create({ missing: true });
			};

			expect(typeof checkTypes).toBe('function');
		},
	);
});

test('model names cannot invoke coercion hooks before validation', () => {
	let calls = 0;

	const name = {
		toString() {
			calls++;

			return 'Unsafe';
		},
	} as unknown as string;

	expect(() => defineModel({ name, table: 'unsafe', fields: { id: field.number() } })).toThrow(
		'Model name must be a nonempty string.',
	);
	expect(calls).toBe(0);
});
