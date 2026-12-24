import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeResourceCommand } from '../../../packages/strata-cli/src/scaffold/makeResource';
import { writeSourceTsconfig } from '../../helpers/sourceTsconfig';

import { captureConsole } from './helpers';

const EMPTY_ROUTES = `import { defineRoutes } from "@getstrata/bootstrap/routes";

export default defineRoutes({});
`;

async function workspace(run: () => Promise<void>) {
	const directory = await mkdtemp(join(tmpdir(), 'strata-resource-'));

	const previous = process.cwd();

	const captured = captureConsole();

	try {
		process.chdir(directory);
		await mkdir('src/routes', { recursive: true });
		await writeFile('src/routes/api.ts', EMPTY_ROUTES);
		await run();
	} finally {
		process.chdir(previous);
		captured.restore();
		await rm(directory, { recursive: true, force: true });
	}
}

test('standalone resource maker still produces one presenter', () =>
	workspace(async () => {
		await makeResourceCommand('Product');
		expect((await readdir('src', { recursive: true })).sort()).toEqual([
			'http',
			'http/resources',
			'http/resources/ProductResource.ts',
			'routes',
			'routes/api.ts',
		]);
		expect(await readFile('src/routes/api.ts', 'utf8')).toBe(EMPTY_ROUTES);
		expect(await readFile('src/http/resources/ProductResource.ts', 'utf8')).toContain(
			'ResourceBase.make({ id: record.id })',
		);
	}));

test('grouped resource files agree on model, validation, projection and policy', () =>
	workspace(async () => {
		const registries = ['src/models/register.ts', 'src/policies/register.ts'];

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
		expect(controller).toContain('ResourceModel.query().orderBy({ id: "asc" }).paginate(page)');
		expect(controller).toContain('show({ record }: Context<{ record: ResourceModel }>)');
		expect(controller).toContain('ResourceModel.create(input)');
		expect(controller).toContain('return record.update(input)');
		const request = await readFile('src/http/requests/Shop/StoreProductRequest.ts', 'utf8');

		expect(request).toContain('name: [required(), stringRule(), maxLength(255)]');
		const policy = await readFile('src/policies/Shop/ProductPolicy.ts', 'utf8');

		expect(policy.match(/return false;/g)).toHaveLength(5);
		const routes = await readFile('src/routes/api.ts', 'utf8');

		expect(routes).toContain(
			'import { defineRoutes, resource } from "@getstrata/bootstrap/routes";',
		);
		expect(routes).toContain(
			'import { ProductController as ShopProductController } from "../http/controllers/Shop/ProductController.ts";',
		);
		expect(routes).toContain(
			'import StoreShopProductRequest from "../http/requests/Shop/StoreProductRequest.ts";',
		);
		// One declaration for the whole resource.
		expect(routes.match(/resource\("/g)).toHaveLength(1);
		expect(routes).toContain(`export default defineRoutes({
  shopProducts: resource("/shop-products", ShopProductController, {
    model: ShopProduct,
    input: { store: StoreShopProductRequest, update: UpdateShopProductRequest },
    output: toShopProductResource,
    actions: { show: { etag: true } },
  }),
});
`);
	}));

test('a second resource extends the routes that are already declared', () =>
	workspace(async () => {
		await writeFile(
			'src/routes/api.ts',
			`import {defineRoutes, get} from "@getstrata/bootstrap/routes";

export default defineRoutes({
  version: get("/version", () => ({ version: 1 })) // kept
});
`,
		);
		await makeResourceCommand('Product', '--crud');
		await makeResourceCommand('Note', '--crud');
		const routes = await readFile('src/routes/api.ts', 'utf8');

		expect(routes).toContain('import {defineRoutes, get, resource} from');
		expect(routes).toContain(
			'version: get("/version", () => ({ version: 1 })), // kept\n  products:',
		);
		expect(routes).toMatch(/\n {2}notes: resource\("\/notes", NoteController, .*\),\n\}\);\n$/);
	}));

for (const [shape, imports, expected] of [
	[
		'a comment after an imported name',
		`import {
  defineRoutes, // the file's own
  get // reads
} from "@getstrata/bootstrap/routes";
`,
		'get, resource // reads\n} from',
	],
	[
		'an import that only a comment and a string mention',
		`import { defineRoutes } from "@getstrata/bootstrap/routes"; // used below
/*
import { resource } from "@getstrata/bootstrap/routes";
*/
const sample = \`
import x from "y";
\`;
`,
		'// used below\nimport { ProductController }',
	],
	[
		'only a type import of the routes module',
		`import type { Context } from "@getstrata/bootstrap/routes";
import { defineRoutes } from "@getstrata/bootstrap/routes"
`,
		'import { defineRoutes, resource } from',
	],
	['no import at all', '', 'import { resource } from "@getstrata/bootstrap/routes";'],
	[
		'an import that names no module',
		'import { defineRoutes } from "@getstrata/bootstrap/routes"\nimport Alias = Other.Name;\n',
		'import { defineRoutes, resource } from',
	],
] as const) {
	test(`a routes file with ${shape} is edited and still parses`, () =>
		workspace(async () => {
			await writeFile('src/routes/api.ts', `${imports}export default defineRoutes({});\n`);
			await makeResourceCommand('Product', '--crud');
			const routes = await readFile('src/routes/api.ts', 'utf8');

			expect(routes).toContain(expected);
			expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(routes)).not.toThrow();
			expect(routes).toContain('from "../models/Product.ts";');
			expect(routes).toMatch(/\n {2}products: resource\("\/products", /);
		}));
}

for (const [reason, content] of [
	['no defineRoutes object', 'export default routes;\n'],
	['two defineRoutes calls', 'defineRoutes({});\ndefineRoutes({});\n'],
	['the key already declared', 'export default defineRoutes({ "products": get("/p", show) });\n'],
	['a name already bound', 'const ProductController = 1;\nexport default defineRoutes({});\n'],
	[
		'a local type of the name to import',
		'type ProductController = string;\nexport default defineRoutes({});\n',
	],
	['a builder name already bound', 'const resource = 1;\nexport default defineRoutes({});\n'],
	[
		'a name imported from elsewhere',
		'import { resource } from "./mine";\nexport default defineRoutes({});\n',
	],
	['a symlinked file', null],
] as const) {
	test(`a routes file with ${reason} is left alone and the line is printed`, () =>
		workspace(async () => {
			if (content === null) {
				await rm('src/routes/api.ts');
				await writeFile('existing.ts', EMPTY_ROUTES);
				await symlink('../../existing.ts', 'src/routes/api.ts');
			} else {
				await writeFile('src/routes/api.ts', content);
			}

			await expect(makeResourceCommand('Product', '--crud')).rejects.toThrow(
				/The route was not added[\s\S]*\n {2}products: resource\("\/products", ProductController, /,
			);
			expect(await readFile('src/routes/api.ts', 'utf8')).toBe(content ?? EMPTY_ROUTES);
			expect(await Bun.file('src/http/controllers/ProductController.ts').exists()).toBe(true);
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
		expect(await readFile('src/routes/api.ts', 'utf8')).toContain('resource("/products"');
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
		expect((await readdir('src', { recursive: true })).sort()).toEqual(['routes', 'routes/api.ts']);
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
			expect(manifest).not.toContain('routes');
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
		expect((await readdir('src', { recursive: true })).sort()).toEqual(['routes', 'routes/api.ts']);
		await mkdir('src/modules/resource-products', { recursive: true });
		await writeFile('src/modules/resource-products/index.js', 'export default {};');
		const before = (await readdir('src', { recursive: true })).sort();

		await expect(makeModelCommand('Product', '--all')).rejects.toThrow('already exists');
		expect((await readdir('src', { recursive: true })).sort()).toEqual(before);
	}));

const PARENT = `import { defineModel, field } from "@getstrata/core/database/model";

export class Store extends defineModel({
  table: "shop_stores",
  primaryKey: "code",
  fields: { code: field.number(), name: field.string() },
}) {}
`;

async function withParent() {
	await writeSourceTsconfig('tsconfig.json');
	await mkdir('src/models', { recursive: true });
	await mkdir('src/policies', { recursive: true });
	await writeFile('src/models/Store.ts', PARENT);
	await writeFile('src/policies/StorePolicy.ts', '');
}

test('--parent nests the routes and takes the foreign key from the route alone', () =>
	workspace(async () => {
		await withParent();
		await writeFile(
			'src/routes/api.ts',
			`import { defineRoutes } from "@getstrata/bootstrap/routes";
import { Store } from "../models/Store.ts";

export default defineRoutes({});
`,
		);
		await makeResourceCommand('Review', '--crud', '--parent=Store');
		const routes = await readFile('src/routes/api.ts', 'utf8');

		expect(routes).toContain('resource("/shop-stores/:store/reviews", ReviewController, {');
		expect(routes).toContain('parent: Store,');
		expect(routes.match(/import \{ Store \}/g)).toHaveLength(1);
		const controller = await readFile('src/http/controllers/ReviewController.ts', 'utf8');

		expect(controller).toContain('.where({ store_id: parent.get("code") })');
		expect(controller).toContain('ResourceModel.create(input, { store_id: parent.get("code") })');
		const model = await readFile('src/models/Review.ts', 'utf8');

		expect(model).toContain('store_id: field.number()');
		expect(model).toContain('static $fillable = ["name"]');
		for (const request of ['StoreReviewRequest', 'UpdateReviewRequest']) {
			expect(await readFile(`src/http/requests/${request}.ts`, 'utf8')).not.toContain('store_id');
		}

		const generated = await readFile('tests/feature/ReviewResource.test.ts', 'utf8');

		expect(generated).toContain('path = "/api/v1/shop-stores/" + store1 + "/reviews";');
		expect(generated).toContain('store_id: 2_147_483_647,');
		expect(generated).toContain('spyOn(StorePolicy.prototype, "view")');
	}));

test('--parent finds the policy of a grouped model beside its model folder', () =>
	workspace(async () => {
		await writeSourceTsconfig('tsconfig.json');
		await mkdir('src/models/Shop', { recursive: true });
		await mkdir('src/policies/Shop', { recursive: true });
		await writeFile(
			'src/models/Shop/LineItem.ts',
			PARENT.replace('class Store', 'class ShopLineItem'),
		);
		await writeFile('src/policies/Shop/LineItemPolicy.ts', '');
		await makeResourceCommand('Review', '--crud', '--parent=ShopLineItem');
		const generated = await readFile('tests/feature/ReviewResource.test.ts', 'utf8');

		expect(generated).toContain(
			'import LineItemPolicy from "../../src/policies/Shop/LineItemPolicy.ts";',
		);
		expect(generated).toContain('spyOn(LineItemPolicy.prototype, "view")');
	}));

for (const [reason, input, message] of [
	['without --crud', ['Review', '--parent=Store'], '--parent requires --crud.'],
	['with a path', ['Review', '--crud', '--parent=shop/Store'], 'names a model class'],
	['of a missing model', ['Review', '--crud', '--parent=Aisle'], 'needs the model Aisle'],
	['without a policy', ['Review', '--crud', '--parent=Store'], 'needs StorePolicy'],
	[
		'with another target',
		['Review', '--crud', '--parent=Store', '--fields', 'store_id:integer'],
		'store_id is a required store:belongsTo:Store',
	],
	[
		'with an optional parent column',
		['Review', '--crud', '--parent=Store', '--fields', 'store:belongsTo:Store?,name:string'],
		'store_id is a required store:belongsTo:Store',
	],
	[
		'with no field of its own',
		['Review', '--crud', '--parent=Store', '--fields', 'store:belongsTo'],
		'needs a field besides the parent store',
	],
] as const) {
	test(`--parent ${reason} is refused before anything is written`, () =>
		workspace(async () => {
			await withParent();

			if (reason === 'without a policy') {
				await rm('src/policies/StorePolicy.ts');
			}

			await expect(makeResourceCommand(...input)).rejects.toThrow(message);
			expect(await Bun.file('src/models/Review.ts').exists()).toBe(false);
		}));
}
