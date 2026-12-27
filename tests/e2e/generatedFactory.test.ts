import { test } from 'bun:test';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createGeneratedSecurityApp } from '../helpers/generatedSecurityApp.ts';
import { GeneratedSecurityAppOwner } from '../helpers/generatedSecurityAppOwner.ts';
import { createIsolatedPostgres, type IsolatedPostgres } from '../helpers/isolatedPostgres.ts';
import { STARTUP_PROBE_OPTIONS } from '../helpers/startupProbe.ts';

test('shipped Factory scaffold preserves selected PostgreSQL scopes through public package exports', async () => {
	const fixture = await createGeneratedSecurityApp('none', STARTUP_PROBE_OPTIONS, {
		sources: true,
	});

	// Reuse the fixture owner's joined child/stream/termination protocol without
	// giving this child-only owner authority to delete the generated app root.
	const identity = crypto.randomUUID().replaceAll('-', '');

	const children = new GeneratedSecurityAppOwner(`generated_security_test_${identity}`);

	const errors: unknown[] = [];

	const databases: IsolatedPostgres[] = [];

	try {
		databases.push(
			await createIsolatedPostgres('factory_a'),
			await createIsolatedPostgres('factory_b'),
		);
		const models = join(fixture.app, 'src/models');

		await mkdir(models, { recursive: true });
		await writeFile(
			join(models, 'Widget.ts'),
			`import { defineModel, field } from '#core/database/modelAuthoring';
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
			`import { defineModel, field } from '#core/database/modelAuthoring';
export class FixturePart extends defineModel({
	table: 'factory_parts',
	fields: { id: field.number(), product_sku: field.string().nullable(), factory_product_id: field.string().nullable() },
}) {
	static $timestamps = false;
}
`,
		);
		const cli = join(fixture.app, 'node_modules/.bin/strata');

		for (const args of [
			['make:factory', 'Widget'],
			['make:factory', 'FixturePart'],
			[
				'make:model',
				'FixtureProduct',
				'-f',
				'--table=factory_products',
				'--primary-key=sku',
				'--key-type=string',
			],
		]) {
			await children.runChild([process.execPath, cli, ...args], fixture.app, 45_000);
		}

		const target = join(fixture.app, 'src/qualification');

		await mkdir(target);
		await copyFile(
			join(import.meta.dir, '../fixtures/generatedFactoryConsumer.ts.txt'),
			join(target, 'consumer.ts'),
		);
		await children.runChild([process.execPath, 'run', 'check'], fixture.app, 45_000);
		await children.runChild(
			[process.execPath, join(target, 'consumer.ts'), ...databases.map(({ url }) => url)],
			fixture.app,
			45_000,
		);
	} catch (error) {
		errors.push(error);
	} finally {
		let childrenConfirmed = true;

		try {
			await children.close();
		} catch (error) {
			childrenConfirmed = false;
			errors.push(error);
		}

		if (childrenConfirmed) {
			for (const database of databases) {
				try {
					await database.drop();
				} catch (error) {
					errors.push(error);
				}
			}

			try {
				await fixture.close();
			} catch (error) {
				errors.push(error);
			}
		} else {
			console.error(
				'Generated Factory child termination unconfirmed; retained fixture',
				fixture.app,
			);
		}
	}

	if (errors.length === 1) {
		throw errors[0];
	}

	if (errors.length) {
		throw new AggregateError(errors, 'Generated Factory test and cleanup failed');
	}
}, 180_000);
