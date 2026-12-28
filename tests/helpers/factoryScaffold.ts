import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The two models the factory scaffolds are made for, importing the authoring names `from`. */
async function writeFactoryModels(app: string, from: string): Promise<void> {
	const models = join(app, 'src/models');

	await mkdir(models, { recursive: true });
	await writeFile(
		join(models, 'Widget.ts'),
		`import { defineModel, field } from '${from}';
export class Widget extends defineModel({
	table: 'factory_rows',
	fields: { id: field.number(), name: field.string(), parent_id: field.number().nullable(), factory_row_id: field.number().nullable() },
}) {
	static $fillable = ['name', 'parent_id', 'factory_row_id'] as const;
	static $timestamps = false;
}
`,
	);
	await writeFile(
		join(models, 'FixturePart.ts'),
		`import { defineModel, field } from '${from}';
export class FixturePart extends defineModel({
	table: 'factory_parts',
	fields: { id: field.number(), product_sku: field.string().nullable(), factory_product_id: field.string().nullable() },
}) {
	static $timestamps = false;
}
`,
	);
}

export { writeFactoryModels };
