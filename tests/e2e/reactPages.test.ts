/**
 * The forms of hydrating pages in Chromium, with JavaScript on and off, over PostgreSQL with
 * row-level security.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { quoteSqlIdentifier, quoteSqlLiteral } from '@getstrata/core/tenant/postgresAppRole';
import type { SQL } from 'bun';
import type { Browser, Page } from 'playwright';

import { launchChromium } from '../../scripts/playwright-chromium';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

/**
 * Loaded by path: the root program must not type-check the fixture's pages, whose route names come
 * from the fixture's own registry.
 */
async function fixtureApp() {
	return (await import(resolve(import.meta.dir, '../fixtures/reactPages/app.ts'))) as {
		startPagesApp(
			environment: Record<string, string>,
			options: { root: string; port: number },
		): Promise<{ readonly server: { stop(closeActive: boolean): Promise<void> } }>;
	};
}

let origin = '';

let admin: SQL;

let browser: Browser;

let finish: () => void;

let running: Promise<void>;

async function migrationsIn(directory: string): Promise<void> {
	const schema = resolve(import.meta.dir, '../../src/bootstrap/auth/accountSchema.ts');

	const rls = resolve(import.meta.dir, '../../src/core/tenant/tenantRlsPolicy.ts');

	await writeFile(
		join(directory, '0001_account_schema.ts'),
		`import { createAccountSchemaMigration } from ${JSON.stringify(schema)};\n` +
			`export default createAccountSchemaMigration('0001_account_schema', { rls: true });\n`,
	);
	await writeFile(
		join(directory, '0002_projects.ts'),
		`import { enableTenantRlsSql } from ${JSON.stringify(rls)};\n` +
			`export default {\n` +
			`  name: '0002_projects',\n` +
			`  async up(db) {\n` +
			`    await db.unsafe('CREATE TABLE projects (id SERIAL PRIMARY KEY, name TEXT NOT NULL, cover TEXT, tenant_id INTEGER NOT NULL DEFAULT app_current_tenant_id() REFERENCES tenant(id))');\n` +
			`    await db.unsafe(enableTenantRlsSql('projects'));\n` +
			`  },\n` +
			`  async down() {},\n` +
			`};\n`,
	);
}

beforeAll(async () => {
	const ready = Promise.withResolvers<void>();

	const done = Promise.withResolvers<void>();

	finish = done.resolve;
	running = withPostgresProvisioningFixture(async (fixture) => {
		// Beside the fixture, so that its pages resolve React; the pages themselves are linked.
		const root = await mkdtemp(resolve(import.meta.dir, '../fixtures/reactPages-'));

		const migrations = join(root, 'src/db/migrations');

		await mkdir(migrations, { recursive: true });
		await symlink(
			resolve(import.meta.dir, '../fixtures/reactPages/resources'),
			join(root, 'resources'),
		);

		const operationsRole = fixture.ownerRole.replace('strata_perm_owner_', 'strata_pages_ops_');

		const migrator = new URL(process.env.MIGRATION_DATABASE_URL ?? '').username;

		await migrationsIn(migrations);
		await fixture.admin.unsafe(
			`CREATE ROLE ${quoteSqlIdentifier(operationsRole)} LOGIN PASSWORD ${quoteSqlLiteral(fixture.password)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS`,
		);
		fixture.ownRole(operationsRole);

		const reserve = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });

		const port = Number(reserve.port);

		await reserve.stop(true);
		origin = `http://127.0.0.1:${port}`;

		const { startPagesApp } = await fixtureApp();

		let server: Awaited<ReturnType<typeof startPagesApp>> | undefined;

		try {
			server = await startPagesApp(
				{
					APP_ENV: 'test',
					APP_URL: origin,
					APP_DATABASE_URL: fixture.connectionUrl(fixture.runtimeRole),
					DATABASE_URL: fixture.connectionUrl(fixture.runtimeRole),
					MIGRATION_DATABASE_URL: fixture.connectionUrl(decodeURIComponent(migrator)),
					OPERATIONS_DATABASE_URL: fixture.connectionUrl(operationsRole),
					CACHE_DRIVER: 'redis',
					REDIS_URL: process.env.REDIS_URL ?? '',
					QUEUE_DRIVER: 'sync',
					MAIL_DRIVER: 'log',
					OTEL_SDK_DISABLED: 'true',
					SESSION_SECRET: 'react-pages-session-secret-of-sufficient-length',
					SIGNED_URL_SECRET: 'react-pages-signing-secret-of-sufficient-length',
					TOKEN_HASH_PEPPER: 'react-pages-token-pepper-of-sufficient-length',
					KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
				},
				{ root, port },
			);

			await fixture.admin.unsafe(
				"INSERT INTO tenant (id, slug) VALUES (1, 'first') ON CONFLICT DO NOTHING",
			);
			admin = fixture.admin;
			browser = await launchChromium();
			ready.resolve();
			await done.promise;
		} finally {
			await browser?.close();
			await server?.server.stop(true);
			await rm(root, { recursive: true, force: true });
		}
	});
	await Promise.race([ready.promise, running]);
}, 120_000);

afterAll(async () => {
	finish();
	await running;
}, 60_000);

async function seed(...names: string[]): Promise<void> {
	await admin.unsafe('TRUNCATE projects RESTART IDENTITY');

	for (const name of names) {
		await admin.unsafe(
			`INSERT INTO projects (name, tenant_id) VALUES (${quoteSqlLiteral(name)}, 1)`,
		);
	}
}

const rows = async () =>
	Array.from(await admin.unsafe('SELECT name, cover FROM projects ORDER BY id'), (row) => ({
		...(row as { name: string; cover: string | null }),
	}));

async function open(path: string, javaScript: boolean): Promise<Page> {
	const context = await browser.newContext({ javaScriptEnabled: javaScript, baseURL: origin });

	context.setDefaultTimeout(10_000);

	const page = await context.newPage();

	await page.goto(path);

	if (javaScript) {
		await page.waitForLoadState('networkidle');
		// Gone after a full page load: proves a refusal keeps the page.
		await page.evaluate('window.stayed = true');
	}

	return page;
}

const stayed = async (page: Page) => (await page.evaluate('window.stayed === true')) === true;

const text = (name: string, content: string, mimeType = 'text/plain') => ({
	name,
	mimeType,
	buffer: Buffer.from(content),
});

for (const javaScript of [true, false]) {
	describe(`JavaScript ${javaScript ? 'on' : 'off'}`, () => {
		test('create shows errors beside the field, keeps the input and then redirects', async () => {
			await seed();

			const page = await open('/projects/create', javaScript);

			await page.getByRole('button', { name: 'Create' }).click();
			await page.getByRole('alert').waitFor();

			const input = page.getByLabel('Name');

			expect(await input.getAttribute('aria-invalid')).toBe('true');
			expect(await input.getAttribute('aria-describedby')).toBe(
				await page.getByRole('alert').getAttribute('id'),
			);

			if (javaScript) {
				expect(await stayed(page)).toBe(true);
			}

			// The handler writes and then refuses: the row is gone when the page is shown.
			await input.fill('rollback');
			await page.getByRole('button', { name: 'Create' }).click();
			await page.getByText('Not that name.').waitFor();
			expect(await input.inputValue()).toBe('rollback');
			expect(await rows()).toEqual([]);

			await input.fill('Atlas');
			await page.getByRole('button', { name: 'Create' }).click();
			await page.getByRole('link', { name: 'Atlas' }).waitFor();
			expect(new URL(page.url()).pathname).toBe('/projects');
			expect(await rows()).toEqual([{ name: 'Atlas', cover: null }]);
			await page.context().close();
		}, 30_000);

		test('edit uploads a file and refuses one the field does not accept', async () => {
			await seed('Atlas');

			const page = await open('/projects/1/edit', javaScript);

			await page.getByLabel('Name').fill('Borealis');
			await page.getByLabel('Cover').setInputFiles(text('c.html', '<p>', 'text/html'));
			await page.getByRole('button', { name: 'Save' }).click();
			await page.getByRole('alert').waitFor();
			expect(await page.getByRole('alert').textContent()).toContain('file type');
			expect(await page.getByLabel('Name').inputValue()).toBe('Borealis');
			expect(await rows()).toEqual([{ name: 'Atlas', cover: null }]);

			await page.getByLabel('Cover').setInputFiles([]);
			await page.getByRole('button', { name: 'Save' }).click();
			await page.getByRole('link', { name: 'Borealis' }).waitFor();
			expect(await rows()).toEqual([{ name: 'Borealis', cover: null }]);

			await page.goto('/projects/1/edit');
			await page.getByLabel('Cover').setInputFiles(text('c.txt', 'front page'));
			await page.getByRole('button', { name: 'Save' }).click();
			await page.getByRole('link', { name: 'Borealis' }).waitFor();
			expect(await rows()).toEqual([{ name: 'Borealis', cover: 'front page' }]);
			await page.context().close();
		}, 30_000);

		test('delete removes a row, and a refusal shows on its own form alone', async () => {
			await seed('locked', 'spare');

			const page = await open('/projects', javaScript);

			await page.getByRole('button', { name: 'Delete locked' }).click();
			await page.getByRole('alert').waitFor();
			expect(await page.getByRole('alert').count()).toBe(1);
			expect(await page.locator('li', { hasText: 'locked' }).getByRole('alert').count()).toBe(1);

			await page.getByRole('button', { name: 'Delete spare' }).click();
			await page.getByRole('link', { name: 'spare' }).waitFor({ state: 'detached' });
			expect(await rows()).toEqual([{ name: 'locked', cover: null }]);
			await page.context().close();
		}, 30_000);

		test('a page that does not hydrate posts and shows its errors', async () => {
			await seed('Atlas');

			const page = await open('/projects/1/settings', javaScript);

			await page.getByLabel('Name').fill('');
			await page.getByRole('button', { name: 'Rename' }).click();
			await page.getByRole('alert').waitFor();
			await page.getByLabel('Name').fill('Cygnus');
			await page.getByRole('button', { name: 'Rename' }).click();
			await page.getByRole('link', { name: 'Cygnus' }).waitFor();
			await page.context().close();
		}, 30_000);
	});
}

test('what was entered before the script ran is what gets posted', async () => {
	await seed('Atlas');

	const context = await browser.newContext({ baseURL: origin });

	context.setDefaultTimeout(10_000);

	const page = await context.newPage();

	const script = Promise.withResolvers<void>();

	await page.route('**/_strata/pages/**', async (route) => {
		await script.promise;
		await route.continue();
	});
	// A module script holds back `DOMContentLoaded`, so wait for the HTML alone.
	await page.goto('/projects/1/preferences', { waitUntil: 'commit' });
	await page.getByLabel('Name').fill('Borealis');
	await page.getByLabel('Visible').uncheck();
	await page.getByLabel('Colour').selectOption('blue');
	await page.getByLabel('Cover').setInputFiles(text('c.txt', 'early'));
	script.resolve();
	await page.waitForLoadState('networkidle');
	await page.evaluate('window.stayed = true');
	await page.getByRole('button', { name: 'Save' }).click();
	await page.getByRole('link', { name: 'Borealis blue hidden' }).waitFor();
	expect(await rows()).toEqual([{ name: 'Borealis blue hidden', cover: 'early' }]);
	await context.close();
}, 30_000);

test('a form whose script is missing still posts', async () => {
	await seed();

	const context = await browser.newContext({ baseURL: origin });

	const page = await context.newPage();

	await page.route('**/_strata/pages/**', (route) => route.fulfill({ status: 404, body: '' }));
	await page.goto('/projects/create');
	await page.getByLabel('Name').fill('Draco');
	await page.getByRole('button', { name: 'Create' }).click();
	await page.getByRole('link', { name: 'Draco' }).waitFor();
	await context.close();
}, 30_000);

test('a token that no longer matches asks for a reload', async () => {
	await seed();

	const page = await open('/projects/create', true);

	await page.context().clearCookies();
	await page.getByLabel('Name').fill('Eridanus');
	await page.getByRole('button', { name: 'Create' }).click();
	await page.getByText('This page has expired, reload it.').waitFor();
	expect(await rows()).toEqual([]);
	await page.context().close();
}, 30_000);

test('only a built script is cacheable', async () => {
	await seed();

	const html = await (await fetch(`${origin}/projects/create`)).text();

	const script = /src="(\/_strata\/pages\/[^"]+)"/.exec(html)?.[1] ?? '';

	const found = await fetch(`${origin}${script}`);

	expect(found.status).toBe(200);
	expect(found.headers.get('cache-control')).toContain('immutable');

	const missing = await fetch(`${origin}/_strata/pages/none.js`);

	expect(missing.status).toBe(404);
	expect(missing.headers.get('cache-control')).toBe('no-store');
});
