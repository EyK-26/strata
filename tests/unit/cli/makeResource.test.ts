import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeResourceCommand } from '../../helpers/scaffoldCommands';
import { writeSourceTsconfig } from '../../helpers/sourceTsconfig';

import { captureConsole } from './helpers';

const EMPTY_ROUTES = `import { defineRoutes } from "@getstrata/framework/routes";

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
			'export const ProductResource = defineJsonResource<{ id: number }>()({',
		);
	}));

test('grouped resource files agree on model, validation, projection and policy', () =>
	workspace(async () => {
		await makeResourceCommand('Shop/Product', '--crud');
		const [migration] = await readdir('src/db/migrations');

		expect(migration).toMatch(/^\d{14}_create_shop_products\.ts$/);
		expect(await readFile('src/models/Shop/Product.ts', 'utf8')).toContain(
			'table: "shop_products"',
		);
		const controller = await readFile('src/http/controllers/Shop/ProductController.ts', 'utf8');

		expect(controller).toContain(
			'import type StoreProductRequest from "../../requests/Shop/StoreProductRequest.ts"',
		);
		expect(controller).toContain('ShopProduct.query().orderBy({ id: "asc" }).paginate(page)');
		expect(controller).toContain('show({ record }: Context<{ record: ShopProduct }>)');
		expect(controller).toContain('ShopProduct.create(input)');
		expect(controller).toContain('return record.update(input)');
		const request = await readFile('src/http/requests/Shop/StoreProductRequest.ts', 'utf8');

		expect(request).toContain('name: [rule.required(), rule.string(), rule.maxLength(255)]');
		const policy = await readFile('src/policies/Shop/ProductPolicy.ts', 'utf8');

		expect(
			policy.match(/return isWorkspaceAdmin\(user\);|return isGlobalAdmin\(user\);/g),
		).toHaveLength(5);
		const routes = await readFile('src/routes/api.ts', 'utf8');

		expect(routes).toContain(
			'import { defineRoutes, resource } from "@getstrata/framework/routes";',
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

test('a unique field is checked by both requests, and an update leaves out its own row', () =>
	workspace(async () => {
		await makeResourceCommand(
			'Category',
			'--crud',
			'--fields',
			'name:string,slug:string:unique,rank:integer?:unique',
		);
		const store = await readFile('src/http/requests/StoreCategoryRequest.ts', 'utf8');

		const update = await readFile('src/http/requests/UpdateCategoryRequest.ts', 'utf8');

		expect(store).toContain('import { Category } from "../../models/Category.ts";');
		expect(store).toContain('slug: unique((value: string) => Category.where({ slug: value })),');
		expect(store).toContain('rank: unique((value: number) => Category.where({ rank: value })),');
		expect(update).toContain('{ id }: Readonly<Record<string, string>>');
		expect(update).toContain('Category.where({ slug: value }).whereNotIn("id", [Number(id)])');
		expect(store).not.toContain('name: unique');
	}));

test.each(['class', 'default', 'new', 'value'])('a unique field named %s generates', (name) =>
	workspace(async () => {
		await makeResourceCommand('Category', '--crud', '--fields', `${name}:string:unique`);

		for (const request of ['StoreCategoryRequest', 'UpdateCategoryRequest']) {
			const source = await readFile(`src/http/requests/${request}.ts`, 'utf8');

			expect(source).toContain(`${name}: unique((value: string) =>`);
			expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(source)).not.toThrow();
		}
	}),
);

test('a second resource extends the routes that are already declared', () =>
	workspace(async () => {
		await writeFile(
			'src/routes/api.ts',
			`import {defineRoutes, get} from "@getstrata/framework/routes";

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
} from "@getstrata/framework/routes";
`,
		'get, resource // reads\n} from',
	],
	[
		'an import that only a comment and a string mention',
		`import { defineRoutes } from "@getstrata/framework/routes"; // used below
/*
import { resource } from "@getstrata/framework/routes";
*/
const sample = \`
import x from "y";
\`;
`,
		'// used below\nimport { ProductController }',
	],
	[
		'only a type import of the routes module',
		`import type { Context } from "@getstrata/framework/routes";
import { defineRoutes } from "@getstrata/framework/routes"
`,
		'import { defineRoutes, resource } from',
	],
	['no import at all', '', 'import { resource } from "@getstrata/framework/routes";'],
	[
		'an import that names no module',
		'import { defineRoutes } from "@getstrata/framework/routes"\nimport Alias = Other.Name;\n',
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

test('resource scaffold keeps trusted workspace fields out of requests, mass assignment and projections', () =>
	workspace(async () => {
		await mkdir('src/config', { recursive: true });
		await writeFile('src/app.ts', 'export default { auth: {}, workspaces: true };');
		await makeResourceCommand('Product', '--crud');
		const [migration] = await readdir('src/db/migrations');

		expect(await readFile(`src/db/migrations/${migration}`, 'utf8')).toContain(
			'schema.createWorkspaceTable("products",',
		);
		const model = await readFile('src/models/Product.ts', 'utf8');

		expect(model).toContain('workspace_id: field.number()');
		expect(model).toContain('static $fillable = ["name"]');
		expect(await readFile('src/http/requests/StoreProductRequest.ts', 'utf8')).not.toContain(
			'workspace_id',
		);
		expect(await readFile('src/http/resources/ProductResource.ts', 'utf8')).not.toContain(
			'workspace_id',
		);
		expect(await readFile('src/routes/api.ts', 'utf8')).toContain('resource("/products"');
	}));

test('--allow=owner writes a policy of the owner and lists their records', () =>
	workspace(async () => {
		await expect(makeResourceCommand('Note', '--crud', '--allow=owner')).rejects.toThrow(
			'add user:belongsTo:User to --fields',
		);
		await expect(makeResourceCommand('Note', '--crud', '--allow=all')).rejects.toThrow(
			'--allow takes admins, users, owner.',
		);
		await writeSourceTsconfig('tsconfig.json');
		await mkdir('src/models', { recursive: true });
		await writeFile(
			'src/models/User.ts',
			'import { defineAccountModel } from "@getstrata/framework/model";\n\nexport class User extends defineAccountModel() {}\n',
		);
		await makeResourceCommand(
			'Note',
			'--crud',
			'--fields=title:string,user:belongsTo',
			'--allow=owner',
		);
		expect(await readFile('src/policies/NotePolicy.ts', 'utf8')).toContain(
			'resource.get("user_id") === user.id',
		);
		expect(await readFile('src/http/controllers/NoteController.ts', 'utf8')).toContain(
			'.where({ user_id: user.id })',
		);
	}));

test('--allow=users writes a policy that lets every signed-in user act, and no guest', () =>
	workspace(async () => {
		await makeResourceCommand('Note', '--crud', '--allow=users');
		const policy = await readFile('src/policies/NotePolicy.ts', 'utf8');

		// Each of the five actions asks for a user, and none for an administrator.
		expect(policy.match(/return user !== null;/g)).toHaveLength(5);
		expect(policy.match(/return /g)).toHaveLength(5);
		expect(policy).not.toContain('Admin');
	}));

test('generated policies and tests follow the workspaces of the application', () =>
	workspace(async () => {
		await makeResourceCommand('Shop/Product', '--crud');
		expect(await readFile('src/policies/Shop/ProductPolicy.ts', 'utf8')).toContain(
			'return isGlobalAdmin(user);',
		);
		const plain = await readFile('tests/feature/Shop/ProductResource.test.ts', 'utf8');

		expect(plain).toContain('const app = useApplication();');
		expect(plain).toContain('app.get("api.shopProducts.index")');
		expect(plain).not.toContain('another workspace');
		// A member also tries the record an administrator made.
		for (const call of ['get', 'patch', 'delete']) {
			expect(plain).toMatch(new RegExp(`member\\.${call}\\(\\s*\\["api\\.shopProducts\\.`));
		}

		expect(plain).toMatch(
			/\.assertInvalid\("name"\)\s*\.assertJsonPath\("code", "validation_failed"\);/,
		);
		expect(plain).toContain('["name", null],');
		expect(plain).toContain('["name", "x".repeat(256)],');
		expect(plain).not.toContain('{ form:');

		await writeFile(
			'src/app.ts',
			'export default { auth: {}, frontend: "react", workspaces: true };',
		);
		await makeResourceCommand('Note', '--crud');
		expect(await readFile('src/policies/NotePolicy.ts', 'utf8')).toContain(
			'return isWorkspaceAdmin(user);',
		);
		expect(await readFile('tests/feature/NoteResource.test.ts', 'utf8')).toContain(
			'test("a record of another workspace is not found"',
		);
		expect(await readFile('tests/feature/NoteResource.test.ts', 'utf8')).toContain(
			'test("a signed-in account that is no member of the workspace is refused"',
		);
	}));

test('--web writes the pages, a controller for them and the routes its forms need', () =>
	workspace(async () => {
		await writeFile('src/routes/web.ts', EMPTY_ROUTES);
		// `--web` implies `--crud`.
		await makeResourceCommand('Product', '--web');

		for (const file of [
			'src/models/Product.ts',
			'resources/js/components/field.tsx',
			'resources/js/components/product-fields.tsx',
			'resources/js/pages/products/index.tsx',
			'resources/js/pages/products/create.tsx',
			'resources/js/pages/products/edit.tsx',
			'src/http/controllers/ProductWebController.ts',
		]) {
			expect(await Bun.file(file).exists()).toBe(true);
		}

		const create = await readFile('resources/js/pages/products/create.tsx', 'utf8');

		expect(create).toContain('useForm("products.store"');
		expect(create).toContain('<Form ');

		// What belongs to no field is shown by the form that was refused.
		for (const name of ['create', 'edit', 'index']) {
			expect(await readFile(`resources/js/pages/products/${name}.tsx`, 'utf8')).toContain(
				'{form.errors.form && ',
			);
		}

		// Hydrating, so that a refused post keeps text too long to travel back.
		for (const name of ['create', 'edit']) {
			expect(await readFile(`resources/js/pages/products/${name}.tsx`, 'utf8')).toContain(
				'export const hydrate = true;',
			);
		}

		const index = await readFile('resources/js/pages/products/index.tsx', 'utf8');

		expect(index).not.toContain('hydrate');
		expect(index).toContain('<Pagination page={links} />');
		const controller = await readFile('src/http/controllers/ProductWebController.ts', 'utf8');

		// An application in another language translates the pages by adding these to its file.
		for (const page of ['index', 'create', 'edit']) {
			const source = await readFile(`resources/js/pages/products/${page}.tsx`, 'utf8');

			expect(source.match(/>[A-Z][^<>{}]*</g)).toBeNull();
		}

		expect(controller).toContain('{ layout: { title: t("Products") } }');
		expect(controller).toContain('{ layout: { title: t("New product") } }');

		expect(controller).toContain('links: result.links(request.url)');
		expect(index).toContain('{records.length === 0 && !links.last && <p>{t("Nothing yet.")}</p>}');
		expect(await readFile('src/routes/web.ts', 'utf8')).toContain(
			'only: ["index", "create", "store", "edit", "update", "destroy"]',
		);
		const tested = await readFile('tests/feature/ProductResource.test.ts', 'utf8');

		expect(tested).toContain('.assertPage(CreateProduct, {});');
		expect(tested).toContain('form: { ...values, name: "x".repeat(256) }');
		expect(tested).toContain('.assertRedirect("/products/create");');
		expect(tested).toContain('await app.assertDatabaseCount("products", 1);');
		// The edit form's write is read back.
		expect(tested).toMatch(
			/get\(\["api\.products\.show", \{ id \}\]\)\)\s*\.assertOk\(\)\s*\.assertJson\(changes\)/,
		);
	}));

test('--web keeps the field component the application has', () =>
	workspace(async () => {
		await writeFile('src/routes/web.ts', EMPTY_ROUTES);
		await mkdir('resources/js/components', { recursive: true });
		await writeFile('resources/js/components/field.tsx', '// mine\n');
		await makeResourceCommand('Product', '--web');
		expect(await readFile('resources/js/components/field.tsx', 'utf8')).toBe('// mine\n');
	}));

test('--web writes a control for each kind of field, starting from its value', () =>
	workspace(async () => {
		await writeFile('src/routes/web.ts', EMPTY_ROUTES);
		await makeResourceCommand(
			'Task',
			'--crud',
			'--web',
			'--fields',
			'title:string,done:boolean,flagged:boolean?,hours:integer=2,cost:float?,due_on:date?,notes:text,meta:json?',
		);
		const fields = await readFile('resources/js/components/task-fields.tsx', 'utf8');

		for (const control of [
			'name="title" label={t("Title")} required />',
			'name="done" label={t("Done")} type="checkbox" />',
			'name="hours" label={t("Hours")} type="number" />',
			'name="cost" label={t("Cost")} type="number" step="any" />',
			'name="due_on" label={t("Due on")} type="date" />',
			'name="notes" label={t("Notes")} type="textarea" required />',
		]) {
			// A long element is wrapped over lines.
			expect(fields.replace(/\s+/g, ' ')).toContain(`<Field form={form} ${control}`);
		}

		expect(fields).toContain('<Field form={form} name="meta" label={t("Meta")} type="textarea" />');
		// What no input holds is not posted, and every required field is named when it is missing.
		const tested = await readFile('tests/feature/TaskResource.test.ts', 'utf8');

		// Every rule is tried on a create and an update alike, and every page is walked.
		for (const entry of [
			'["title", null]',
			'["title", "x".repeat(256)]',
			'["done", null]',
			'["hours", null]',
			'["notes", null]',
		]) {
			expect(tested).toContain(entry);
		}

		expect(tested).toMatch(/client\.patch\([^;]*\[name\]: value[^;]*assertInvalid\(name\)/);
		// The edit form types a value where the API update clears one, and reads it back.
		expect(tested).toContain('{ form: edits }');
		expect(tested).toContain('.assertJson(edits);');
		expect(tested).toMatch(/const edits = \{[^}]*cost: 2\.5,/);
		for (const action of ['index', 'edit', 'update', 'destroy']) {
			expect(tested).toContain(`"tasks.${action}"`);
		}

		expect(tested).toMatch(/assertInvalid\(\s*"title",\s*"done",\s*"notes",?\s*\)/);
		const create = await readFile('resources/js/pages/tasks/create.tsx', 'utf8');

		expect(create).toContain('done: false,');
		expect(create).toContain('hours: 2,');
		expect(create).toContain('title: "",');
		const edit = await readFile('resources/js/pages/tasks/edit.tsx', 'utf8');

		expect(edit).toContain('flagged: task.flagged ?? false,');
		expect(edit).toContain('due_on: task.due_on ?? "",');
		expect(edit).toContain('title: task.title,');
		expect(edit).toContain('meta: task.meta === null ? "" : JSON.stringify(task.meta, null, 2),');
		expect(create).toContain('meta: "",');
	}));

test('--web tests no refusal of a form that accepts whatever it is sent', () =>
	workspace(async () => {
		await writeFile('src/routes/web.ts', EMPTY_ROUTES);
		await makeResourceCommand('Memo', '--crud', '--web', '--fields', 'body:text?');
		const tested = await readFile('tests/feature/MemoResource.test.ts', 'utf8');

		expect(tested).toContain('{ form: values }');
		expect(tested).not.toContain('A refused post');
		expect(tested).not.toContain('invalid input is refused');
	}));

test('--web posts a form of nothing but checkboxes without expecting it to be refused', () =>
	workspace(async () => {
		await writeFile('src/routes/web.ts', EMPTY_ROUTES);
		await makeResourceCommand('Flag', '--crud', '--web', '--fields', 'on:boolean');
		const tested = await readFile('tests/feature/FlagResource.test.ts', 'utf8');

		expect(tested).not.toContain('A refused post');
		expect(tested).toContain('[["on", null]] as const');
	}));

test('--web names the routes of a two-word resource as the routes file does', () =>
	workspace(async () => {
		await writeFile('src/routes/web.ts', EMPTY_ROUTES);
		await makeResourceCommand('ReqJson', '--web');
		expect(await readFile('src/routes/web.ts', 'utf8')).toContain(
			'reqJsons: resource("/req-jsons"',
		);
		const files = [
			'resources/js/components/req-json-fields.tsx',
			'resources/js/pages/req-jsons/index.tsx',
			'resources/js/pages/req-jsons/create.tsx',
			'resources/js/pages/req-jsons/edit.tsx',
			'tests/feature/ReqJsonResource.test.ts',
		];

		for (const file of files) {
			const source = await readFile(file, 'utf8');

			expect(source).toContain('reqJsons.');
			expect(source).not.toMatch(/["`]req-jsons\./);
		}

		const index = await readFile('resources/js/pages/req-jsons/index.tsx', 'utf8');

		expect(index).toContain('<h1>{t("Req jsons")}</h1>');
	}));

test('the flags of --crud need it', () =>
	workspace(async () => {
		await expect(makeResourceCommand('Task', '--fields', 'name:string')).rejects.toThrow(
			'--fields requires --crud',
		);
		await expect(makeResourceCommand('Task', '--parent=Store')).rejects.toThrow(
			'--parent requires --crud',
		);
		expect(await Bun.file('src/models/Task.ts').exists()).toBe(false);
	}));

test('--web is refused beside --parent, and in an application without pages', () =>
	workspace(async () => {
		await withParent();
		await expect(
			makeResourceCommand('Review', '--crud', '--web', '--parent=Store'),
		).rejects.toThrow('does not write nested pages');

		await writeFile('src/app.ts', 'export default { auth: {}, frontend: "api" };');
		await expect(makeResourceCommand('Product', '--crud', '--web')).rejects.toThrow(
			'needs an application with pages',
		);
		expect(await Bun.file('src/models/Product.ts').exists()).toBe(false);
		expect(await Bun.file('src/models/Review.ts').exists()).toBe(false);
	}));

test('repeated CRUD flags fail before creating files', () =>
	workspace(async () => {
		await expect(makeResourceCommand('Product', '--crud', '--crud')).rejects.toThrow(
			'given more than once',
		);
		expect((await readdir('src', { recursive: true })).sort()).toEqual(['routes', 'routes/api.ts']);
	}));

test('model -a and resource --crud register the complete feature by discovery alone', () =>
	workspace(async () => {
		const { makeModelCommand } = await import('../../helpers/scaffoldCommands');

		await makeModelCommand('-a', 'Product');
		await makeResourceCommand('Shop/Order', '--crud');
		await expect(readdir('src/modules')).rejects.toMatchObject({ code: 'ENOENT' });
		for (const [name, folder] of [
			['Product', ''],
			['Order', 'Shop/'],
		] as const) {
			for (const path of [
				`src/models/${folder}${name}.ts`,
				`src/policies/${folder}${name}Policy.ts`,
				`src/db/factories/${folder}${name}Factory.ts`,
				`src/db/seeders/${folder}${name}Seeder.ts`,
				`src/http/requests/${folder}Update${name}Request.ts`,
				`tests/feature/${folder}${name}Resource.test.ts`,
			]) {
				expect(await Bun.file(path).exists()).toBe(true);
			}
		}

		// The class name alone would decide for "orders"; the route is /shop-orders.
		expect(await readFile('src/policies/Shop/OrderPolicy.ts', 'utf8')).toContain(
			'static resource = "shop-orders";',
		);
		expect(await readFile('src/policies/ProductPolicy.ts', 'utf8')).not.toContain(
			'static resource',
		);
	}));

test('invalid combinations and a second generation leave no partial output', () =>
	workspace(async () => {
		const { makeModelCommand } = await import('../../helpers/scaffoldCommands');

		await expect(makeModelCommand('Product', '-a', '--table=other')).rejects.toThrow('alone');
		expect((await readdir('src', { recursive: true })).sort()).toEqual(['routes', 'routes/api.ts']);
		await makeModelCommand('Product', '--all');
		const before = (await readdir('src', { recursive: true })).sort();

		await expect(makeModelCommand('Product', '--all')).rejects.toThrow('already exists');
		expect((await readdir('src', { recursive: true })).sort()).toEqual(before);
	}));

const PARENT = `import { defineModel, field } from "@getstrata/framework/model";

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
			`import { defineRoutes } from "@getstrata/framework/routes";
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
		expect(controller).toContain('Review.create(input, { store_id: parent.get("code") })');
		const model = await readFile('src/models/Review.ts', 'utf8');

		expect(model).toContain('store_id: field.number()');
		expect(model).toContain('static $fillable = ["name"]');
		for (const request of ['StoreReviewRequest', 'UpdateReviewRequest']) {
			expect(await readFile(`src/http/requests/${request}.ts`, 'utf8')).not.toContain('store_id');
		}

		const generated = await readFile('tests/feature/ReviewResource.test.ts', 'utf8');

		expect(generated).toContain('["api.reviews.index", { store }]');
		expect(generated).toContain('store_id: 2_147_483_647,');
		expect(generated).toContain('{ store: 2_147_483_647 }');
	}));

test('the test of a nested resource acts as the account that owns the parent', () =>
	workspace(async () => {
		await writeSourceTsconfig('tsconfig.json');
		await mkdir('src/models', { recursive: true });
		await writeFile(
			'src/models/User.ts',
			'import { defineAccountModel } from "@getstrata/framework/model";\n\nexport class User extends defineAccountModel() {}\n',
		);
		const owned = ['--crud', '--fields=title:string,user:belongsTo', '--allow=owner'];

		await makeResourceCommand('Post', ...owned);
		await makeResourceCommand('Comment', '--crud', '--parent=Post', '--fields=body:text');
		await makeResourceCommand('Vote', ...owned, '--parent=Post');
		const comment = await readFile('tests/feature/CommentResource.test.ts', 'utf8');

		expect(comment).toContain('const signedIn = await app.user({ role: "admin" });');
		expect(comment).toContain('createPostFactory(signedIn.id)');
		expect(comment).toContain('return { values, changes, post: post1, signedIn };');
		expect(comment).toContain('const client = app.actingAs(signedIn);');
		const vote = await readFile('tests/feature/VoteResource.test.ts', 'utf8');

		expect(vote).toContain('const signedIn = await app.user({ role: "admin" });');
		expect(vote).toContain('expect([200, 404]).toContain(listed.status);');
		expect(vote).toContain('import { expect, test } from "bun:test";');

		await makeResourceCommand('Draft', '--crud', '--fields=user:belongsTo:User?,title:string');
		await makeResourceCommand('Note', '--crud', '--parent=Draft', '--fields=body:text');
		expect(await readFile('tests/feature/NoteResource.test.ts', 'utf8')).toContain(
			'user_id: signedIn.id',
		);
		await rm('src/db/factories/DraftFactory.ts');
		await makeResourceCommand('Remark', '--crud', '--parent=Draft', '--fields=body:text');
		expect(await readFile('tests/feature/RemarkResource.test.ts', 'utf8')).toContain(
			'user_id: signedIn.id',
		);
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

		expect(generated).toContain('["api.reviews.index", { shop_line_item }]');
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

test('a model is imported under another name only where the file already has its own', () =>
	workspace(async () => {
		await writeSourceTsconfig('tsconfig.json');
		await writeFile('src/routes/web.ts', EMPTY_ROUTES);
		await mkdir('resources/js', { recursive: true });
		await mkdir('src/models', { recursive: true });
		await writeFile(
			'src/models/User.ts',
			'import { defineAccountModel } from "@getstrata/framework/model";\n\nexport class User extends defineAccountModel() {}\n',
		);
		await makeResourceCommand('Create', '--web', '--fields', 'name:string');
		await makeResourceCommand('Context', '--crud', '--fields', 'name:string', '--parent', 'Create');
		await makeResourceCommand(
			'Policy',
			'--crud',
			'--allow',
			'owner',
			'--fields',
			'title:string,user:belongsTo',
		);
		const read = (path: string) => readFile(path, 'utf8');

		const web = await read('src/http/controllers/CreateWebController.ts');

		expect(web).toContain('import { Create as CreateModel } from "../../models/Create.ts";');
		expect(web).toContain('await CreateModel.create(input);');
		expect(web).toContain('import Create from "../../../resources/js/pages/creates/create.tsx";');

		const api = await read('src/http/controllers/CreateController.ts');

		expect(api).toContain('import { Create } from "../../models/Create.ts";');

		const nested = await read('src/http/controllers/ContextController.ts');

		expect(nested).toContain('import { Context as ContextModel } from "../../models/Context.ts";');
		expect(nested).toContain('import type { Create } from "../../models/Create.ts";');
		expect(nested).toContain('show({ record }: Context<{ record: ContextModel }>)');

		const policy = await read('src/policies/PolicyPolicy.ts');

		expect(policy).toContain('import type { Policy as PolicyModel } from "../models/Policy.ts";');
		expect(policy).toContain('view(user: AuthUser | null, resource: PolicyModel): boolean');
		expect(await read('src/http/requests/StoreCreateRequest.ts')).not.toContain('export type');
	}));

test('a parent declared outside the models folder is imported from its file and has no factory', () =>
	workspace(async () => {
		await writeSourceTsconfig('tsconfig.json');
		await mkdir('src/modules/billing', { recursive: true });
		await writeFile(
			'src/modules/billing/plan.ts',
			'import { defineModel, field } from "@getstrata/framework/model";\n\nexport class Plan extends defineModel({ table: "plans", fields: { id: field.number(), name: field.string() } }) {}\n',
		);
		await makeResourceCommand('Invoice', '--crud', '--fields=title:string,plan:belongsTo:Plan');

		expect(await readFile('src/models/Invoice.ts', 'utf8')).toContain(
			'import { Plan } from "../modules/billing/plan.ts";',
		);
		const generated = await readFile('tests/feature/InvoiceResource.test.ts', 'utf8');

		expect(generated).toContain('Plan.create({');
		expect(generated).not.toContain('createPlanFactory');
	}));
