// What the factories that `make:factory` writes do against PostgreSQL: relations, selected scopes,
// rollback and expiry. The installed scaffold and its types are `tests/e2e/generatedFactory`.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { collectSpawnOutput } from '../../../scripts/bun-test-output';
import { writeFactoryModels } from '../../helpers/factoryScaffold';
import { createGeneratedCliApp } from '../../helpers/generatedCliApp';
import { createIsolatedPostgres, type IsolatedPostgres } from '../../helpers/isolatedPostgres';

let app: Awaited<ReturnType<typeof createGeneratedCliApp>>;

const databases: IsolatedPostgres[] = [];

beforeAll(async () => {
	app = await createGeneratedCliApp({ workspaces: false, packages: true });
	databases.push(
		await createIsolatedPostgres('factory_a'),
		await createIsolatedPostgres('factory_b'),
	);
});

afterAll(async () => {
	for (const database of databases) {
		await database.drop();
	}

	await app?.close();
});

test('scaffolded factories persist into the selected database and transaction only', async () => {
	await writeFactoryModels(app.directory, '#core/database/modelAuthoring');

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
		const made = await app.strata(args);

		expect(made.code, made.stderr).toBe(0);
	}

	const target = join(app.directory, 'src/qualification');

	await mkdir(target);
	await copyFile(
		join(import.meta.dir, '../../fixtures/generatedFactoryConsumer.ts.txt'),
		join(target, 'consumer.ts'),
	);

	const consumer = Bun.spawn(
		[
			process.execPath,
			`--tsconfig-override=${app.tsconfig}`,
			join(target, 'consumer.ts'),
			...databases.map(({ url }) => url),
		],
		{ cwd: app.directory, env: app.env, stdout: 'pipe', stderr: 'pipe' },
	);

	const { output, exitCode } = await collectSpawnOutput(consumer);

	expect(exitCode, output).toBe(0);
});
