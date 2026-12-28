import { test } from 'bun:test';
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFactoryModels } from '../helpers/factoryScaffold.ts';
import { createGeneratedSecurityApp } from '../helpers/generatedSecurityApp.ts';
import { GeneratedSecurityAppOwner } from '../helpers/generatedSecurityAppOwner.ts';
import { STARTUP_PROBE_OPTIONS } from '../helpers/startupProbe.ts';

test('the installed factory scaffolds compile against the published package and build records', async () => {
	const fixture = await createGeneratedSecurityApp('none', STARTUP_PROBE_OPTIONS);

	// Reuse the fixture owner's joined child/stream/termination protocol without
	// giving this child-only owner authority to delete the generated app root.
	const identity = crypto.randomUUID().replaceAll('-', '');

	const children = new GeneratedSecurityAppOwner(`generated_security_test_${identity}`);

	const errors: unknown[] = [];

	try {
		await writeFactoryModels(fixture.app, '@getstrata/framework/model');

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
			join(import.meta.dir, '../fixtures/generatedFactoryContracts.ts.txt'),
			join(target, 'consumer.ts'),
		);
		await children.runChild([process.execPath, 'run', 'check'], fixture.app, 45_000);
		await children.runChild([process.execPath, join(target, 'consumer.ts')], fixture.app, 45_000);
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
});
