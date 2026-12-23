import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeResourceCommand } from '../../../packages/strata-cli/src/scaffold/makeResource';

import { captureConsole } from './helpers';

async function workspace(run: () => Promise<void>) {
	const directory = await mkdtemp(join(tmpdir(), 'strata-resource-'));

	const previous = process.cwd();

	const captured = captureConsole();

	try {
		process.chdir(directory);
		await run();
	} finally {
		process.chdir(previous);
		captured.restore();
		await rm(directory, { recursive: true, force: true });
	}
}

test('standalone resource maker still produces one presenter', () =>
	workspace(async () => {
		await makeResourceCommand('--help');
		await makeResourceCommand('Product');
		expect((await readdir('src', { recursive: true })).sort()).toEqual([
			'http',
			'http/resources',
			'http/resources/ProductResource.ts',
		]);
		expect(await readFile('src/http/resources/ProductResource.ts', 'utf8')).toContain(
			'ResourceBase.make({ id: record.id })',
		);
	}));

test('grouped resource files agree on model, validation, projection and policy', () =>
	workspace(async () => {
		const registries = ['src/models/register.ts', 'src/policies/register.ts', 'src/routes/api.ts'];

		for (const path of registries) {
			await mkdir(join(path, '..'), { recursive: true });
			await writeFile(path, `// app owns ${path}\n`);
		}

		await makeResourceCommand('Shop/Product', '--crud');
		for (const path of registries) {
			expect(await readFile(path, 'utf8')).toBe(`// app owns ${path}\n`);
		}

		const [migration] = await readdir('src/db/migrations');

		expect(migration).toMatch(/^\d{14}_create_shop_products\.ts$/);
		expect(await readFile('src/models/Shop/Product.ts', 'utf8')).toContain(
			'table: "shop_products"',
		);
		const controller = await readFile('src/http/controllers/Shop/ProductController.ts', 'utf8');

		expect(controller).toContain(
			'import type StoreProductRequest from "../../requests/Shop/StoreProductRequest.ts"',
		);
		expect(controller).toContain('ResourceModel.query()');
		expect(controller).toContain('show(record: ResourceModel)');
		expect(controller).toContain('destroy(record: ResourceModel)');
		expect(controller).toContain('return record.update(values)');
		expect(controller).not.toContain('validate(request)');
		expect(controller).toContain('ResourceModel.create(values)');
		expect(controller).not.toContain('database.model(');
		expect(controller).toContain('.orderBy({ id: "asc" })');
		const request = await readFile('src/http/requests/Shop/StoreProductRequest.ts', 'utf8');

		expect(request).toContain('name: [required(), stringRule(), minLength(1), maxLength(120)]');
		const policy = await readFile('src/policies/Shop/ProductPolicy.ts', 'utf8');

		expect(policy.match(/return false;/g)).toHaveLength(5);
		const routes = await readFile('src/routes/Shop/shop-products.ts', 'utf8');

		expect(routes).toContain('kernel.resource(apiPrefix + "/shop-products",');
		expect(routes).toContain('policy: "shop-products"');
		expect(routes).toMatch(
			/requests: \{ store: StoreProductRequest, update: UpdateProductRequest \}/,
		);
		expect(routes).toContain('resource: toProductResource');
		expect(routes).toContain('resourceController({');
	}));

for (const link of [false, true]) {
	test(`route ${link ? 'symlink' : 'collision'} rolls back the bundle`, () =>
		workspace(async () => {
			await mkdir('src/routes', { recursive: true });
			const route = 'src/routes/products.ts';

			const original = link ? 'existing.ts' : route;

			await writeFile(original, '// user-owned route\n');

			if (link) {
				await symlink('../../existing.ts', route);
			}

			const before = (await readdir('src', { recursive: true })).sort();

			await expect(makeResourceCommand('Product', '--crud')).rejects.toThrow('already exists');
			expect((await readdir('src', { recursive: true })).sort()).toEqual(before);
			expect(await readFile(original, 'utf8')).toBe('// user-owned route\n');
		}));
}

test('resource scaffold keeps trusted RLS fields out of requests, mass assignment and projections', () =>
	workspace(async () => {
		await mkdir('src/config', { recursive: true });
		await writeFile('src/config/app.ts', 'export default { tenancy: "rls" };');
		await makeResourceCommand('Product', '--crud');
		const [migration] = await readdir('src/db/migrations');

		expect(await readFile(`src/db/migrations/${migration}`, 'utf8')).toContain(
			'schema.enableTenantRls("products")',
		);
		const model = await readFile('src/models/Product.ts', 'utf8');

		expect(model).toContain('tenant_id: field.number()');
		expect(model).toContain('static $fillable = ["name"]');
		expect(await readFile('src/http/requests/StoreProductRequest.ts', 'utf8')).not.toContain(
			'tenant_id',
		);
		expect(await readFile('src/http/resources/ProductResource.ts', 'utf8')).not.toContain(
			'tenant_id',
		);
		expect(await readFile('src/routes/products.ts', 'utf8')).toContain('resourceController({');
	}));

test('the generated HTTP test signs in the way the application authenticates', () =>
	workspace(async () => {
		await makeResourceCommand('Shop/Product', '--crud');
		const bearer = await readFile('tests/feature/Shop/ProductResource.test.ts', 'utf8');

		expect(bearer).toContain('import { createApp } from "../../../src/bootstrap/createApp.ts";');
		expect(bearer).toContain('testEnvironment(process.env, { rls: false })');
		expect(bearer).toContain('abilities: resourceAbilities("shop-products")');
		expect(bearer).toContain('client.actingAs({ bearer: token })');
		expect(bearer).not.toContain('withCsrf');

		await mkdir('src/config', { recursive: true });
		await writeFile('src/config/app.ts', 'export default { frontend: "react", tenancy: "rls" };');
		await makeResourceCommand('Note', '--crud');
		const cookie = await readFile('tests/feature/NoteResource.test.ts', 'utf8');

		expect(cookie).toContain('testEnvironment(process.env, { rls: true })');
		expect(cookie).toContain('await client.withCsrf();');
		expect(cookie).not.toContain('bearer');
		expect(cookie).not.toContain('resourceAbilities');
	}));

test('repeated CRUD flags fail before creating files', () =>
	workspace(async () => {
		await expect(makeResourceCommand('Product', '--crud', '--crud')).rejects.toThrow(
			'Specify --crud only once',
		);
		expect(await readdir('.')).toEqual([]);
	}));

test('model -a and resource --crud register the complete feature without editing application registries', () =>
	workspace(async () => {
		const { makeModelCommand } =
			await import('../../../packages/strata-cli/src/scaffold/makeModel');

		await writeFile('strata.config.ts', 'export default { modulesDirectory: "features" };');
		await makeModelCommand('-a', 'Product');
		await makeResourceCommand('Shop/Order', '--crud', '--register');
		for (const [name, route, folder] of [
			['Product', 'products', ''],
			['Order', 'shop-orders', 'Shop/'],
		] as const) {
			const manifest = await readFile(`features/resource-${route}/index.ts`, 'utf8');

			expect(manifest).toContain('models: [ResourceModel]');
			expect(manifest).toContain(`new ${name}Policy()`);
			expect(manifest).toContain(`routes: create${folder.replace('/', '')}${name}Routes`);
			expect(manifest).toContain(`abilities: { member: resourceAbilities("${route}") }`);
			for (const path of [
				`src/db/factories/${folder}${name}Factory.ts`,
				`src/db/seeders/${folder}${name}Seeder.ts`,
				`src/http/requests/${folder}Update${name}Request.ts`,
				`tests/feature/${folder}${name}Resource.test.ts`,
			]) {
				expect(await Bun.file(path).exists()).toBe(true);
			}
		}
	}));

test('CRUD registration detects prior module entrypoints and invalid combinations without partial output', () =>
	workspace(async () => {
		const { makeModelCommand } =
			await import('../../../packages/strata-cli/src/scaffold/makeModel');

		await expect(makeModelCommand('Product', '-a', '--table=other')).rejects.toThrow('alone');
		await expect(makeResourceCommand('Product', '--register')).rejects.toThrow('requires --crud');
		await expect(
			makeResourceCommand('Product', '--crud', '--register', '--register'),
		).rejects.toThrow('only once');
		expect(await readdir('.')).toEqual([]);
		await mkdir('src/modules/resource-products', { recursive: true });
		await writeFile('src/modules/resource-products/index.js', 'export default {};');
		const before = (await readdir('src', { recursive: true })).sort();

		await expect(makeModelCommand('Product', '--all')).rejects.toThrow('already exists');
		expect((await readdir('src', { recursive: true })).sort()).toEqual(before);
	}));
