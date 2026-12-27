import { beforeAll, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describeScaffoldedApps } from '../../helpers/scaffoldedApp';

describeScaffoldedApps('scaffolded field types', (project) => {
	const { succeed, typeCheck, httpTests } = project;

	beforeAll(project.addCatalog, 120_000);

	test('an encrypted field migrates, checks and passes its HTTP test', async () => {
		await succeed(
			'make:model',
			'Guest',
			'-a',
			'--fields=passport:encrypted:unique,note:encrypted?',
		);
		await typeCheck();
		await succeed('migrate');
		expect(await succeed('model:check')).toContain('match their tables');
		await succeed('migrate', '--test');
		await httpTests();
	}, 120_000);

	test('a json field takes every JSON value but null, on create and update', async () => {
		await succeed('make:model', 'Note', '-a', '--fields=data:json');
		await succeed('migrate');
		await succeed('migrate', '--test');
		const path = join(project.app.directory, 'tests/feature/NoteResource.test.ts');

		const generated = await readFile(path, 'utf8');

		for (const [created, updated] of [
			['[]', '""'],
			['""', '0'],
			['{}', 'false'],
			['false', '[1, "a"]'],
			['0', '{}'],
		]) {
			await writeFile(
				path,
				generated
					.replace('data: { source: "test" }', `data: ${created}`)
					.replace('data: { source: "update" }', `data: ${updated}`),
			);
			await httpTests();
		}

		await writeFile(path, generated);
	}, 120_000);

	test('a decimal or date the column cannot hold is refused by the request', async () => {
		const path = join(project.app.directory, 'tests/feature/ProductResource.test.ts');

		const generated = await readFile(path, 'utf8');

		// The largest value NUMERIC(20, 6) takes, then the first it does not.
		await writeFile(
			path,
			generated
				.replace(
					'const created = await client.postJson(path, values);',
					`for (const refused of [
        { price: "100000000000000" },
        { price: "1.0000001" },
        { published_at: "0000-01-01T00:00:00Z" },
      ]) {
        expect((await client.postJson(path, { ...values, ...refused })).status).toBe(422);
      }

      const created = await client.postJson(path, values);`,
				)
				.replace('price: "19.990000",', 'price: "99999999999999.999999",'),
		);
		await httpTests();
		await writeFile(path, generated);
	}, 60_000);
});
