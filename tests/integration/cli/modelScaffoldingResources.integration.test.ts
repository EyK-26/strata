import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SQL } from 'bun';

import { describeScaffoldedApps } from '../../helpers/scaffoldedApp';

describeScaffoldedApps('scaffolded resources and forms', (project) => {
	const { succeed, typeCheck, httpTests } = project;

	test('--allow opens a resource to users or to owners, tests included', async () => {
		const web = project.profile.frontend === 'react' ? ['--web'] : ['--crud'];

		await succeed('make:resource', 'Leaflet', ...web, '--fields=title:string', '--allow=users');
		await succeed(
			'make:resource',
			'Diary',
			...web,
			'--fields=title:string,user:belongsTo',
			'--allow=owner',
		);
		// Under a parent only its owner may view.
		const nested = ['--crud', '--parent=Diary'];

		await succeed('make:resource', 'Entry', ...nested, '--fields=body:text');
		await succeed(
			'make:resource',
			'Stamp',
			...nested,
			'--fields=body:text,user:belongsTo',
			'--allow=owner',
		);
		// Under a parent that may have no owner, and under one only administrators may view.
		await succeed(
			'make:resource',
			'Sketch',
			'--crud',
			'--fields=title:string,user:belongsTo:User?',
			'--allow=owner',
		);
		await succeed(
			'make:resource',
			'Stroke',
			'--crud',
			'--parent=Sketch',
			'--fields=body:text',
			'--allow=users',
		);
		await succeed('make:resource', 'Shelf', '--crud', '--fields=title:string');
		await succeed(
			'make:resource',
			'Slot',
			'--crud',
			'--parent=Shelf',
			'--fields=body:text,user:belongsTo',
			'--allow=owner',
		);
		// Models named as what the generated files themselves declare or import.
		await succeed('make:resource', 'Create', ...web, '--fields=title:string');
		await succeed('make:resource', 'Edit', ...web, '--fields=title:string');

		// And as what the pages call their form and their route, or as a word of JavaScript.
		for (const name of ['Form', 'Route', 'Package']) {
			await succeed('make:resource', name, ...web, '--fields=title:string');
		}

		await succeed('make:resource', 'Context', '--crud', '--parent=Create', '--fields=body:text');
		await succeed(
			'make:resource',
			'Policy',
			'--crud',
			'--fields=title:string,user:belongsTo',
			'--allow=owner',
		);
		await typeCheck();
		await succeed('migrate');
		await succeed('migrate', '--test');

		// Under tenancy the owner of the tables is held to their row-level security too.
		if (project.profile.tenancy === 'rls') {
			const sql = new SQL(project.database.url);

			try {
				expect(
					await sql`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'diaries'`,
				).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
			} finally {
				await sql.close();
			}
		}

		// The pages hydrate, and the bundler resolves the framework through the app's tsconfig alone.
		const tsconfig = join(project.app.directory, 'tsconfig.json');

		const original = await readFile(tsconfig, 'utf8');

		const { compilerOptions } = JSON.parse(await readFile(project.app.tsconfig, 'utf8'));

		const config = JSON.parse(original);

		config.compilerOptions.paths = compilerOptions.paths;
		await writeFile(tsconfig, JSON.stringify(config));

		try {
			await httpTests('tests/feature/LeafletResource.test.ts');
			await httpTests('tests/feature/DiaryResource.test.ts');
			await httpTests('tests/feature/EntryResource.test.ts');
			await httpTests('tests/feature/StampResource.test.ts');
			await httpTests('tests/feature/StrokeResource.test.ts');
			await httpTests('tests/feature/SlotResource.test.ts');

			for (const name of ['Create', 'Edit', 'Form', 'Route', 'Package', 'Context', 'Policy']) {
				await httpTests(`tests/feature/${name}Resource.test.ts`);
			}
		} finally {
			await writeFile(tsconfig, original);
		}

		const ownerless = await project.app.strata(
			['make:resource', 'Orphan', '--crud', '--allow=owner'],
			{
				env: project.environment,
			},
		);

		expect(ownerless.code).toBe(1);
		expect(ownerless.stderr).toContain('add user:belongsTo:User to --fields');
	}, 180_000);

	test('--web writes forms for every field type, required, nullable and defaulted', async () => {
		if (project.profile.frontend !== 'react') {
			return;
		}

		const types = 'string text integer float decimal boolean uuid date timestamp json'.split(' ');

		const defaults = [
			'a',
			'b',
			'3',
			'1.5',
			'9.5',
			'false',
			'0b9b5c1e-4a53-4f0b-9d55-0c6f9b2b8a11',
			'2026-01-02',
			'2026-01-02T03:04:05.000Z',
			'{}',
		];

		const fields = [
			...types.map((type) => `${type}_required:${type}`),
			...types.map((type) => `${type}_nullable:${type}?`),
			...types.map((type, index) => `${type}_defaulted:${type}=${defaults[index]}`),
			'blob:binary?',
			'author:belongsTo:User',
			'editor:belongsTo:User?',
		];

		await succeed('make:resource', 'Sample', '--web', `--fields=${fields.join(',')}`);
		await typeCheck();
		await succeed('migrate');
		await succeed('migrate', '--test');

		// What a browser posts: a blank for every empty control, and an edit page sent back as it is.
		await writeFile(
			join(project.app.directory, 'tests/feature/SampleForms.test.ts'),
			`import { expect, test } from "bun:test";
import { useApplication } from "#bootstrap/testing";

const app = useApplication();

const text = (value: unknown) =>
  value === null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);

const form = (values: Record<string, unknown>) =>
  new URLSearchParams(
    Object.entries(values).flatMap(([name, value]): [string, string][] =>
      value === false ? [] : [[name, text(value)]],
    ),
  );

test("blank and unchanged controls are accepted", async () => {
  const user = await app.user({ role: "admin" });
  const client = app.actingAs(user);
  const posted = {
    ${types.map((type, index) => `${type}_required: ${JSON.stringify(type === 'json' ? '[1]' : type === 'boolean' ? 'on' : type === 'string' || type === 'text' ? 'x' : defaults[index])},`).join('\n    ')}
    ${types.map((type) => `${type}_nullable: null,`).join('\n    ')}
    ${types.map((type, index) => `${type}_defaulted: ${JSON.stringify(type === 'boolean' ? false : defaults[index])},`).join('\n    ')}
    author_id: user.id,
    editor_id: null,
  };

  (await client.get("samples.create")).assertOk();
  (await client.post("samples.store", form(posted))).assertRedirect("/samples");

  const stored = (await client.get("api.samples.index")).assertOk().json.data[0];

  // A blank nullable string stays text; a blank nullable value of a format is cleared.
  expect(stored.string_nullable).toBe("");
  expect(stored.uuid_nullable).toBeNull();
  expect(stored.decimal_nullable).toBeNull();
  expect(stored.timestamp_nullable).toBeNull();
  expect(stored.json_nullable).toBeNull();
  expect(stored.json_required).toEqual([1]);
  (await client.get(["samples.edit", { id: stored.id }])).assertOk();

  const { id, ...values } = stored;

  (await client.patch(["samples.update", { id }], form(values))).assertRedirect("/samples");
  (await client.get(["api.samples.show", { id }])).assertOk().assertJson(values);
  (
    await client.post("samples.store", form({ ...posted, json_required: "{" }), {
      headers: { accept: "application/json" },
    })
  ).assertInvalid("json_required");
});
`,
		);
		// The pages hydrate, and the bundler resolves the framework through the app's tsconfig alone.
		const tsconfig = join(project.app.directory, 'tsconfig.json');

		const original = await readFile(tsconfig, 'utf8');

		const { compilerOptions } = JSON.parse(await readFile(project.app.tsconfig, 'utf8'));

		const config = JSON.parse(original);

		config.compilerOptions.paths = compilerOptions.paths;
		await writeFile(tsconfig, JSON.stringify(config));

		try {
			await httpTests('tests/feature/Sample');
		} finally {
			await writeFile(tsconfig, original);
		}
	}, 180_000);
});
