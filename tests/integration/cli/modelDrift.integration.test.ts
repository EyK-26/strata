import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createGeneratedCliApp } from '../../helpers/generatedCliApp';

// The line `migrate` adds in development: it boots nothing and never changes the command's result.
let app: Awaited<ReturnType<typeof createGeneratedCliApp>>;

beforeAll(async () => {
	app = await createGeneratedCliApp({ frontend: 'api', tenancy: 'none' });
}, 120_000);

afterAll(async () => {
	await app?.close();
}, 60_000);

const moduleFile = async (source: string) => {
	const directory = join(app.directory, 'src/modules/drift-probe');

	await mkdir(directory, { recursive: true });
	await writeFile(join(directory, 'index.ts'), source);

	return () => rm(directory, { recursive: true, force: true });
};

const NOT_COMPARED = 'Models were not compared with the database: ';

test('migrate runs no provider of the application for the drift line', async () => {
	// As a provider would that opens a listener and fails before it registers the cleanup.
	const remove = await moduleFile(`export default {
  name: "drift-probe",
  providers: [{ name: "drift-probe", register() {
    Bun.serve({ port: 0, fetch: () => new Response() });
    throw new TypeError("a provider ran");
  } }],
};
`);

	try {
		const result = await app.strata(['migrate']);

		expect(result).toMatchObject({ code: 0, stdout: 'No pending migrations.\n' });
		expect(result.stderr).not.toContain(NOT_COMPARED);
	} finally {
		await remove();
	}
}, 90_000);

test('a module that fails to load is reported by its own words, and migrate succeeds', async () => {
	const remove = await moduleFile('throw new TypeError("the probe module is broken");\n');

	try {
		const result = await app.strata(['migrate']);

		expect(result).toMatchObject({ code: 0, stdout: 'No pending migrations.\n' });
		expect(result.stderr).toContain(`${NOT_COMPARED}Cannot load infrastructure module `);
		expect(result.stderr).toContain('index.ts: the probe module is broken\n');
		expect(result.stderr).not.toContain('TypeError');
	} finally {
		await remove();
	}
}, 90_000);

test('a catalog that cannot be read is diagnosed, and migrate succeeds', async () => {
	const url = new URL(app.env.DATABASE_URL ?? '');

	url.password = 'wrong';

	const result = await app.strata(['migrate'], {
		env: { DATABASE_URL: url.href, APP_DATABASE_URL: url.href },
	});

	expect(result).toMatchObject({ code: 0, stdout: 'No pending migrations.\n' });
	// The runtime login, not the one that had just migrated.
	expect(result.stderr).toContain(
		`${NOT_COMPARED}PostgreSQL rejected the login "${app.roles.runtime}" (APP_DATABASE_URL) `,
	);
	expect(result.stderr).not.toContain('MIGRATION_DATABASE_URL');
}, 90_000);
