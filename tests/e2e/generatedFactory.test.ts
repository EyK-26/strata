import { expect, test } from 'bun:test';
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { collectSpawnOutput } from '../../scripts/bun-test-output';
import { writeFactoryModels } from '../helpers/factoryScaffold.ts';
import { createGeneratedSecurityApp } from '../helpers/generatedSecurityApp.ts';
import { STARTUP_PROBE_OPTIONS } from '../helpers/startupProbe.ts';

test('the installed factory scaffolds compile against the published package and build records', async () => {
	const fixture = await createGeneratedSecurityApp(false, STARTUP_PROBE_OPTIONS);

	const run = async (...args: string[]) => {
		const child = Bun.spawn([process.execPath, ...args], {
			cwd: fixture.app,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 45_000,
		});

		const { exitCode, output } = await collectSpawnOutput(child);

		expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
	};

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
			await run(cli, ...args);
		}

		const target = join(fixture.app, 'src/qualification');

		await mkdir(target);
		await copyFile(
			join(import.meta.dir, '../fixtures/generatedFactoryContracts.ts.txt'),
			join(target, 'consumer.ts'),
		);
		await run('run', 'check');
		await run(join(target, 'consumer.ts'));
	} finally {
		await fixture.close();
	}
});
