import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	makeControllerCommand,
	makeMigrationCommand,
	makeModuleCommand,
	scaffoldCommands,
} from '@getstrata/cli/scaffold';

import { makeResourceCommand } from '../../../packages/strata-cli/src/scaffold/makeResource';
import { renderCliRegisterTs } from '../../../packages/strata-starter/src/renderCli';

async function workspace(
	run: (root: string, command: (...args: string[]) => Promise<void>) => Promise<void>,
) {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'strata-model-generator-')));

	const cwd = process.cwd();

	try {
		process.chdir(root);
		const loader = scaffoldCommands['make:model'];

		expect(typeof loader).toBe('function');

		if (!loader) {
			throw new Error('make:model must be part of the public scaffold registry.');
		}

		const command = await loader();

		await run(root, async (...args) => {
			await command(...args);
		});
	} finally {
		process.chdir(cwd);
		await rm(root, { recursive: true, force: true });
	}
}

test('make:model generates a concise model class without companion files or migrations', () =>
	workspace(async (root, command) => {
		await mkdir(join(root, 'src/models'), { recursive: true });
		const register = join(root, 'src/models/register.ts');

		await writeFile(register, '// app-owned orchestration\n');
		await command('Invoice');
		const code = await readFile(join(root, 'src/models/Invoice.ts'), 'utf8');

		expect(code).toContain('from "@getstrata/core/database/model"');
		expect(code).toContain('class Invoice extends defineModel({');
		expect(code).toContain('table: "invoices"');
		expect(code).toContain('id: field.number()');
		expect(code).toContain('export class Invoice');
		expect(code).not.toContain('primaryKey:');
		expect(code).not.toContain('defineTable');
		expect(code).not.toContain('Repository');
		expect(code).not.toContain('registerModelClass');
		expect(code).toContain('static $fillable = [] as const');
		expect(code).toContain('static $timestamps = false');
		expect(await readFile(register, 'utf8')).toBe('// app-owned orchestration\n');
		expect(await Bun.file(join(root, 'src/modules/invoice/repository.ts')).exists()).toBe(false);
		expect(existsSync(join(root, 'src/db/migrations'))).toBe(false);
	}));

test('make:model supports nested names and explicit legacy table/string key metadata', () =>
	workspace(async (root, command) => {
		await command(
			'Billing/Invoice',
			'--table=legacy_invoice',
			'--primary-key=invoice_id',
			'--key-type=string',
		);
		const code = await readFile(join(root, 'src/models/Billing/Invoice.ts'), 'utf8');

		expect(code).toContain('class BillingInvoice extends defineModel({');
		expect(code).toContain('invoice_id: field.string()');
		expect(code).toContain('table: "legacy_invoice"');
		expect(code).toContain('primaryKey: "invoice_id"');
		expect(code).toContain('static $fillable = ["invoice_id"] as const');
	}));

test('make:model refuses collisions and keeps the original bytes', () =>
	workspace(async (root, command) => {
		await command('Invoice');
		const path = join(root, 'src/models/Invoice.ts');

		await writeFile(path, '// handwritten model');
		await expect(command('invoice')).rejects.toThrow(/already exists/i);
		expect(await readFile(path, 'utf8')).toBe('// handwritten model');
	}));

test('make:model rejects symlinked output parents and leaf files', () =>
	workspace(async (root, command) => {
		await mkdir(join(root, 'outside'));
		await mkdir(join(root, 'src'));
		await symlink(join(root, 'outside'), join(root, 'src/models'));
		await expect(command('Invoice')).rejects.toThrow(/symbolic link/i);
		expect(await Bun.file(join(root, 'outside/Invoice.ts')).exists()).toBe(false);
		await rm(join(root, 'src/models'));
		await mkdir(join(root, 'src/models'));
		const target = join(root, 'outside/target.ts');

		await writeFile(target, 'keep');
		await symlink(target, join(root, 'src/models/Invoice.ts'));
		await expect(command('Invoice')).rejects.toThrow(/already exists|symbolic link/i);
		expect(await readFile(target, 'utf8')).toBe('keep');
	}));

for (const name of [
	'../Lead',
	'/absolute',
	'A/../Lead',
	'A//Lead',
	'A\\Lead',
	'!!!',
	'1Lead',
	'Lead.ts',
	'register',
	'index',
]) {
	test(`make:model rejects unsafe or reserved name ${JSON.stringify(name)}`, () =>
		workspace(async (_root, command) => {
			await expect(command(name)).rejects.toThrow(/name|path|reserved/i);
		}));
}

for (const option of [
	'--table=a;DROP',
	'--table=',
	'--primary-key=id.name',
	'--primary-key=__proto__',
	'--key-type=uuid',
	'--force',
	'--migrations',
	'-mm',
	'-mX',
	'--factory=no',
]) {
	test(`make:model rejects unsupported option ${option}`, () =>
		workspace(async (_root, command) => {
			await expect(command('Lead', option)).rejects.toThrow(/option|table|key|identifier/i);
		}));
}

test('make:model help explains separate migrations without creating files', () =>
	workspace(async (root, command) => {
		const logs: string[] = [];

		const previous = console.log;

		try {
			console.log = (...args: unknown[]) => {
				logs.push(args.join(' '));
			};
			await command('--help');
		} finally {
			console.log = previous;
		}
		expect(logs.join('\n')).toContain('--key-type');
		expect(logs.join('\n')).toContain('make:migration');
		expect(existsSync(join(root, 'src/models'))).toBe(false);
	}));

test('generated registries leave built-in scaffold registration to the package', () => {
	expect(renderCliRegisterTs()).not.toContain('"make:model"');
});

test('make:model shares table inflection with ORM relation defaults', () =>
	workspace(async (root, command) => {
		for (const [name, path, table] of [
			['Person', 'Person', 'people'],
			['Company', 'Company', 'companies'],
			['Fish', 'Fish', 'fish'],
			['News', 'News', 'news'],
			['SalesPerson', 'SalesPerson', 'sales_people'],
			['Billing/Child', 'Billing/Child', 'billing_children'],
			['HTTPStatus', 'HttpStatus', 'http_statuses'],
		] as const) {
			await command(name);
			const code = await readFile(join(root, 'src/models', `${path}.ts`), 'utf8');

			expect(code).toContain(`table: "${table}"`);
		}

		await command('Sheep', '--table=legacy_flock');
		expect(await readFile(join(root, 'src/models/Sheep.ts'), 'utf8')).toContain(
			'table: "legacy_flock"',
		);
	}));

test('make:model with a seeder alone does not assume a migration or a name column', () =>
	workspace(async (root, command) => {
		await command('Warehouse', '--seeder');
		const seeder = await readFile(join(root, 'src/db/seeders/WarehouseSeeder.ts'), 'utf8');

		expect(seeder).toContain('export async function WarehouseSeeder(');
		expect(seeder).toContain('DatabaseSession | TransactionSession');
		expect(seeder).not.toContain('firstOrCreate');
		expect(seeder).not.toContain('models/Warehouse');
	}));

test('make:model bundles nested companions with an inferred record and matching string key', () =>
	workspace(async (root, command) => {
		await command('Shop/Product', '-mfsc', '--primary-key=sku', '--key-type=string');
		const read = (file: string) => readFile(join(root, 'src', file), 'utf8');

		expect(await read('models/Shop/Product.ts')).toContain('static $fillable = ["sku", "name"]');
		const factory = await read('db/factories/Shop/ProductFactory.ts');

		expect(factory).toContain('ShopProduct } from "../../../models/Shop/Product.ts"');
		expect(factory).toContain('type ShopProductRecord = ModelAttributes<ShopProduct>;');
		expect(await read('db/seeders/Shop/ProductSeeder.ts')).toContain('function ProductSeeder(');
		const controller = await read('http/controllers/Shop/ProductController.ts');

		expect(controller).toContain('readonly index');
		expect(controller).not.toContain('readonly destroy');
		const migrations = await readdir(join(root, 'src/db/migrations'));

		expect(migrations).toEqual([expect.stringMatching(/^\d{14}_create_shop_products\.ts$/)]);
		const schema = await read(`db/migrations/${migrations[0]}`);

		expect(schema).toContain('schema.create("shop_products", (table) => {');
		expect(schema).toContain('table.text("sku").primary();');
		expect(schema).toContain('table.string("name", 255);');
		expect(schema).toContain('table.timestamps();');
		expect(schema).not.toContain('tenant_id');
		expect(schema).toContain('schema.dropIfEmpty("shop_products", context);');
	}));

test('make:model honors RLS for a bundled migration and excludes untrusted tenant assignment', () =>
	workspace(async (root, command) => {
		await mkdir(join(root, 'src/config'), { recursive: true });
		await writeFile(join(root, 'src/config/app.ts'), 'export default {tenancy:"rls",views:false};');
		for (const option of [
			'--primary-key=tenant_id',
			'--table=MixedCase',
			`--table=${'x'.repeat(50)}`,
		]) {
			await expect(command('Invoice', '-m', option)).rejects.toThrow(/RLS|PostgreSQL/);
		}

		await expect(makeModuleCommand('x'.repeat(50), '--rls')).rejects.toThrow(
			'too long for PostgreSQL identifiers',
		);
		expect(await readdir(join(root, 'src'))).toEqual(['config']);
		await command('Invoice', '--migration', '--factory', '--controller', '--seeder', '--resource');
		const model = await readFile(join(root, 'src/models/Invoice.ts'), 'utf8');

		expect(model).toContain('id: field.number(),\n    tenant_id: field.number(),');
		expect(model).toContain('static $fillable = ["name"]');
		const [file] = await readdir(join(root, 'src/db/migrations'));

		const migration = await readFile(join(root, `src/db/migrations/${file}`), 'utf8');

		expect(migration).toContain('table.id();');
		expect(migration).toMatch(
			/table\s*\.foreignId\("tenant_id", "integer"\)\s*\.defaultRaw\("app_current_tenant_id\(\)"\)\s*\.constrained\("tenant"\);/,
		);
		// Unique, so a child table can hold a tenant-scoped composite foreign key to it.
		expect(migration).toContain('table.unique(["tenant_id", "id"], "invoices_tenant_id_id_idx");');
		expect(migration).toContain('schema.enableTenantRls("invoices");');
		expect(migration).toContain('schema.dropIfEmpty("invoices", context);');
		const controller = await readFile(
			join(root, 'src/http/controllers/InvoiceController.ts'),
			'utf8',
		);

		expect(controller).toContain('readonly destroy');
		expect(controller).toContain('privateJsonResponse(InvoiceResource(record), { status: 201 })');
		expect(controller).not.toContain('createdResponse');
		expect(controller).not.toContain('readonly edit');
		expect(controller).not.toContain('readonly create');
	}));

test('make:model rejects unsupported tenancy and duplicate flags before writing files', () =>
	workspace(async (root, command) => {
		await mkdir(join(root, 'src/config'), { recursive: true });
		await writeFile(join(root, 'src/config/app.ts'), 'export default {tenancy:"custom"};');
		await expect(command('Product', '-mfsc')).rejects.toThrow('custom tenancy');
		await expect(command('Product', '-f', '--factory')).rejects.toThrow('duplicate');
		await expect(command('Product', 'Other')).rejects.toThrow('one model name');
		expect(await readdir(join(root, 'src'))).toEqual(['config']);
	}));

test('a late controller collision rolls back all new files and preserves application code', () =>
	workspace(async (root, command) => {
		await makeControllerCommand('Product');
		const controller = join(root, 'src/http/controllers/ProductController.ts');

		await writeFile(controller, '// custom');
		await expect(command('Product', '-mfsc')).rejects.toThrow('Controller already exists');
		expect(await readFile(controller, 'utf8')).toBe('// custom');
		expect(await readdir(join(root, 'src'))).toEqual(['http']);
	}));

test('model-aware resource generation uses the existing class, its key, and a selected field', () =>
	workspace(async (root) => {
		const models = join(root, 'src/models/Sales');

		await mkdir(models, { recursive: true });
		const path = join(models, 'Product.ts');

		const source = `import { defineModel, field } from ${JSON.stringify(import.meta.resolve('@getstrata/core/database/model'))};
export class Product extends defineModel({
  table: 'catalog_products',
  primaryKey: 'sku',
  fields: { sku: field.string(), label: field.string().nullable(), cost: field.number() },
}) { static $fillable = ['label'] as const; }`;

		await writeFile(path, source);
		await makeControllerCommand(
			'ProductController',
			'--resource',
			'--model',
			'Sales/Product',
			'--field=label',
		);
		const controller = join(root, 'src/http/controllers/ProductController.ts');

		const generated = await readFile(controller, 'utf8');

		expect(generated).toContain('from "../../models/Sales/Product.ts"');
		expect(generated).toContain('Product.query().paginate(page)');
		expect(generated).toContain('Product.create(values, { sku: crypto.randomUUID() })');
		expect(generated).not.toContain('database.model(');
		expect(generated).toContain('ProductResource');
		expect(generated).toContain('export class SaveProductRequest');
		expect(generated).toContain('record.get("label")');
		expect(generated).not.toContain('Collection<');
		expect(generated).not.toContain('cost');
		expect(await readFile(path, 'utf8')).toBe(source);
		await expect(
			makeControllerCommand(
				'ProductController',
				'--resource',
				'--model=Sales/Product',
				'--field=label',
			),
		).rejects.toThrow('already exists');
		expect(await readFile(controller, 'utf8')).toBe(generated);
	}));

test('model-aware resource generation refuses invalid requests before writing', () =>
	workspace(async (root) => {
		const models = join(root, 'src/models');

		const outside = join(root, 'unrelated');

		await mkdir(models, { recursive: true });
		await mkdir(outside);
		const source = `import { defineModel, field } from ${JSON.stringify(import.meta.resolve('@getstrata/core/database/model'))};
export default class Product extends defineModel({
  table: 'catalog_products',
  fields: { id: field.number(), stock: field.number(), label: field.string(), secret: field.string(), notes: field.string() },
}) {
  static $fillable = ['label'] as const;
  static $hidden = ['secret'] as const;
  static $visible = ['id', 'label'] as const;
}`;

		await writeFile(join(models, 'Product.ts'), source);
		await writeFile(
			join(models, 'SaveReportRequest.ts'),
			`import { defineModel, field } from ${JSON.stringify(import.meta.resolve('@getstrata/core/database/model'))};
export default class SaveReportRequest extends defineModel({
  table: 'reports',
  fields: { id: field.json<string>(), 'display-name': field.string() },
}) { static $fillable = ['display-name'] as const; }`,
		);
		await writeFile(join(models, 'Unrelated.ts'), 'export class Unrelated {}');
		await writeFile(join(outside, 'Product.ts'), 'throw new Error("must not import");');
		await symlink(outside, join(models, 'Outside'));
		await symlink(join(outside, 'Product.ts'), join(models, 'Alias.ts'));
		for (const [options, message] of [
			[['--model=Product'], 'requires --resource'],
			[['--resource', '--field=label'], 'requires --model'],
			[['--resource', '--model'], 'requires a model name'],
			[['--resource', '--model=Product', '--model', 'Product'], 'only once'],
			[['--resource', '--model=../Product'], 'valid relative name'],
			[['--resource', '--model=Nested/Product'], 'was not found'],
			[['--resource', '--model=Outside/Product'], 'regular model file'],
			[['--resource', '--model=Alias'], 'regular model file'],
			[['--resource', '--model=Unrelated'], 'authored model class'],
			[['--resource', '--model=Product'], 'choose a text field with --field'],
			[['--resource', '--model=Product', '--field=stock'], 'choose a text field with --field'],
			[['--resource', '--model=Product', '--field=id'], 'distinct from the primary key'],
			[['--resource', '--model=Product', '--field=secret'], 'require public model fields'],
			[['--resource', '--model=Product', '--field=notes'], 'require public model fields'],
			[
				['--resource', '--model=Product', '--key-type=boolean'],
				'--key-type must be number or string',
			],
			[
				['--resource', '--model=Product', '--field=label', '--key-type=string'],
				'declared number primary key',
			],
			[['--resource', '--model=SaveReportRequest', '--field=display-name'], 'Specify --key-type'],
		] as const) {
			await expect(makeControllerCommand('Nested/Product', ...options)).rejects.toThrow(message);
		}

		await makeControllerCommand('--help');
		expect(await readdir(join(root, 'src'))).toEqual(['models']);
		await makeControllerCommand(
			'--resource',
			'--model=Product',
			'Nested/Product',
			'--field',
			'label',
		);
		const generated = await readFile(
			join(root, 'src/http/controllers/Nested/ProductController.ts'),
			'utf8',
		);

		expect(generated).toContain('import Product from "../../../models/Product.ts"');
		expect(generated.match(/request: Request,\s+record: Product/g)).toHaveLength(3);
		expect(generated).not.toContain('RouteRequest');
		expect(generated).toContain('Product.create(values)');
		expect(generated).not.toContain('randomUUID');
		await makeControllerCommand(
			'Report',
			'--resource',
			'--model=SaveReportRequest',
			'--field=display-name',
			'--key-type=string',
		);
		const report = await readFile(join(root, 'src/http/controllers/ReportController.ts'), 'utf8');

		expect(report).toContain(
			'import ResourceSaveReportRequest from "../../models/SaveReportRequest.ts"',
		);
		expect(report).toContain('record.get("display-name")');

		await mkdir(join(root, 'src/config'));
		await writeFile(join(root, 'src/config/app.ts'), 'export default {tenancy:"rls"};');
		await writeFile(
			join(models, 'WorkspaceItem.ts'),
			`import { defineModel, field } from ${JSON.stringify(import.meta.resolve('@getstrata/core/database/model'))};
export class WorkspaceItem extends defineModel({
  table: 'workspace_items',
  fields: { id: field.number(), tenant_id: field.string() },
}) {}`,
		);
		await expect(
			makeControllerCommand(
				'WorkspaceItem',
				'--resource',
				'--model=WorkspaceItem',
				'--field=tenant_id',
			),
		).rejects.toThrow('Workspace ownership cannot be edited');
		expect(existsSync(join(root, 'src/http/controllers/WorkspaceItemController.ts'))).toBe(false);
	}));

for (const views of [true, false]) {
	test(`resource scaffold supports model actions and custom domain stubs for views=${views}`, () =>
		workspace(async (root, command) => {
			await mkdir(join(root, 'src/config'), { recursive: true });
			await writeFile(join(root, 'src/config/app.ts'), `export default {views:${views}};`);
			await expect(makeControllerCommand('Product', '--resource', '--resource')).rejects.toThrow(
				'only once',
			);
			await makeControllerCommand('ProductController', '--resource');
			await command('Order', '--resource');
			const path = join(root, 'src/http/controllers/ProductController.ts');

			const source = await readFile(path, 'utf8');

			const bundled = await readFile(join(root, 'src/http/controllers/OrderController.ts'), 'utf8');

			expect(bundled).toContain('Order.create(values)');
			expect(bundled).not.toContain('501');
			expect(source).not.toContain('interface');
			expect(source).not.toContain('constructor(');
			await writeFile(path, new Bun.Transpiler({ loader: 'ts' }).transformSync(source));
			const { ProductController } = await import(path);

			const controller = new ProductController();

			const request = new Request('https://example.com/products');

			for (const name of ['index', 'store', 'show', 'update', 'destroy'] as const) {
				const action = controller[name];

				expect((await action(request)).status).toBe(501);
			}

			await expect(command('Invalid', '--resource', '--primary-key=name')).rejects.toThrow(
				'distinct from name',
			);
		}));
}

test('make:module infers RLS for a React app and reserves the module_ prefix', () =>
	workspace(async (root, command) => {
		await mkdir(join(root, 'src/config'), { recursive: true });
		await writeFile(
			join(root, 'src/config/app.ts'),
			'export default {tenancy:"rls",frontend:"react"};',
		);
		await makeModuleCommand('Tasks', '--with-web');
		const [moduleMigration] = await readdir(join(root, 'src/db/migrations'));

		expect(moduleMigration).toMatch(/^\d{14}_create_tasks\.ts$/);
		const moduleSql = await readFile(join(root, `src/db/migrations/${moduleMigration}`), 'utf8');

		expect(moduleSql).toContain('schema.create("module_tasks", (table) => {');
		expect(moduleSql).toContain(
			'table.unique(["tenant_id", "id"], "module_tasks_tenant_id_id_idx");',
		);
		expect(existsSync(join(root, 'src/modules/tasks/webRoutes.ts'))).toBe(true);

		for (const args of [
			['ModuleTask', '-m'],
			['ModuleTask'],
			['Billing/Task', '--table=module_tasks'],
			['Task', '--table=Module_Tasks', '-m'],
			['Task', '--table=MODULE_x'],
		]) {
			await expect(command(...args)).rejects.toThrow(
				'the module_ prefix is reserved for RLS module tables',
			);
		}

		for (const name of ['create_module_tasks', 'CreateModuleTasks', 'create module_notes']) {
			await expect(makeMigrationCommand(name)).rejects.toThrow('make:migration cannot use table');
		}

		expect(await readdir(join(root, 'src/db/migrations'))).toEqual([String(moduleMigration)]);
		expect(existsSync(join(root, 'src/models/ModuleTask.ts'))).toBe(false);
		expect(existsSync(join(root, 'src/models/Task.ts'))).toBe(false);

		await makeMigrationCommand('add_status_to_module_tasks');
		await command('Task', '--table=modules_tasks');
		expect(await readdir(join(root, 'src/db/migrations'))).toHaveLength(2);
	}));

test('make:module refuses explicit RLS and the reserved RLS table prefix in a non-RLS app', () =>
	workspace(async (root) => {
		await expect(makeModuleCommand('Task', '--rls')).rejects.toThrow(
			'make:module --rls requires an app configured for PostgreSQL RLS.',
		);
		await expect(makeModuleCommand('ModuleTask')).rejects.toThrow(
			'make:module in a non-RLS app cannot use table "module_tasks"',
		);
		expect(existsSync(join(root, 'src'))).toBe(false);
	}));

test('every scaffold command reports its output relative to the application root', () =>
	workspace(async (root) => {
		await mkdir(join(root, 'src/config'), { recursive: true });
		await writeFile(join(root, 'src/config/app.ts'), 'export default {tenancy:"none",views:true};');
		const argumentsFor: Record<string, string[]> = {
			'make:listener': ['WidgetShipped', '--event', 'widgets.shipped'],
			'make:view': ['widgets/show'],
			'make:module': ['Gadget', '--with-web'],
			'make:model': ['Widget', '-mc'],
			'make:factory': ['Widget'],
			'make:migration': ['create_parts'],
		};

		const logs: string[] = [];

		const previous = console.log;

		console.log = (...args: unknown[]) => {
			logs.push(args.join(' '));
		};
		try {
			for (const [command, loader] of Object.entries(scaffoldCommands)) {
				logs.push(`# ${command}`);
				await (
					await loader()
				)(...(argumentsFor[command] ?? [`Sample${command.slice(5)}`]));
			}
		} finally {
			console.log = previous;
		}

		const created = logs.filter((line) => line.startsWith('Created '));

		expect(created.length).toBeGreaterThanOrEqual(Object.keys(scaffoldCommands).length);
		for (const line of created) {
			const path = line.slice(line.indexOf(': ') + 2);

			expect(path, line).not.toContain(root);
			expect(path, line).toMatch(/^(?:src|resources|tests)\//);
			expect(existsSync(join(root, path)), line).toBe(true);
		}
	}));

test('a create migration blocks every maker before it leaves companion files', () =>
	workspace(async (root, command) => {
		const directory = join(root, 'src/db/migrations');

		await makeMigrationCommand('CreateCategories');
		const [name] = await readdir(directory);

		expect(name).toMatch(/^\d{14}_create_categories\.ts$/);
		const path = join(directory, String(name));

		const original = await readFile(path, 'utf8');

		const before = (await readdir(root, { recursive: true })).sort();

		for (const attempt of [
			() => command('Category', '-mfsc', '--resource'),
			() => command('Store/Item', '--table=categories', '-m'),
			() => makeModuleCommand('Category', '--with-web'),
			() => makeResourceCommand('Category', '--crud'),
			() => makeMigrationCommand('create categories'),
		]) {
			await expect(attempt()).rejects.toThrow(String(name));
			expect((await readdir(root, { recursive: true })).sort()).toEqual(before);
			expect(await readFile(path, 'utf8')).toBe(original);
		}

		await command('Category');
		await makeMigrationCommand('add_status_to_categories');
		await makeMigrationCommand('create_categories_archive');
		expect(await readdir(directory)).toHaveLength(3);
	}));

test('paired and module migrations reserve their table across generators and timestamps', () =>
	workspace(async (root, command) => {
		await command('Order', '-m');
		await expect(makeMigrationCommand('create_orders')).rejects.toThrow('create_orders.ts');
		await makeModuleCommand('Ticket');
		await expect(command('Ticket', '-m')).rejects.toThrow('create_tickets.ts');
		const directory = join(root, 'src/db/migrations');

		await writeFile(join(directory, '0003_create_tags.ts'), 'throw Error("do not import");');
		await expect(command('Tag', '-m')).rejects.toThrow('0003_create_tags.ts');
		expect(await readdir(directory)).toHaveLength(3);
	}));

test('the RLS module table and a same-named ordinary table are independent', () =>
	workspace(async (root, command) => {
		await mkdir(join(root, 'src/config'), { recursive: true });
		await writeFile(join(root, 'src/config/app.ts'), 'export default {tenancy:"rls"};');
		await makeModuleCommand('Tasks');
		await command('Task', '-m');
		await expect(makeMigrationCommand('create_tasks')).rejects.toThrow('create_tasks.ts');
		expect(await readdir(join(root, 'src/db/migrations'))).toHaveLength(2);
	}));

test('migrations created within one second run in the order they were created', () =>
	workspace(async (root, command) => {
		const directory = join(root, 'src/db/migrations');

		// A later migration already exists for this second, and one after it: the new files
		// sort after both, whatever the wall clock says.
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, '0001_starter_schema.ts'), '');
		await writeFile(join(directory, '29991231235959_zz_existing.ts'), '');
		await command('Task', '-m');
		await makeMigrationCommand('add_due_to_tasks');
		await makeMigrationCommand('add_owner_to_tasks');

		const created = (await readdir(directory)).sort();

		expect(created).toEqual([
			'0001_starter_schema.ts',
			'29991231235959_zz_existing.ts',
			'30000101000000_create_tasks.ts',
			'30000101000001_add_due_to_tasks.ts',
			'30000101000002_add_owner_to_tasks.ts',
		]);
		expect(await readFile(join(directory, created[3] ?? ''), 'utf8')).toContain(
			'name: "30000101000001_add_due_to_tasks"',
		);
	}));

test('a migration created in a new second takes the current timestamp', () =>
	workspace(async (root) => {
		const directory = join(root, 'src/db/migrations');

		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, '20000101000000_old.ts'), '');
		await makeMigrationCommand('create_widgets');

		const [, created] = (await readdir(directory)).sort();

		expect(created).toMatch(/^\d{14}_create_widgets\.ts$/);
		expect(created?.slice(0, 4)).toBe(String(new Date().getUTCFullYear()));
	}));

test('standalone factories omit timestamps and scoped string keys generate composite guidance', () =>
	workspace(async (root, command) => {
		await mkdir(join(root, 'src/config'), { recursive: true });
		await writeFile(join(root, 'src/config/app.ts'), 'export default {tenancy:"rls"};');
		await command('Category', '--factory');
		await command('InventoryItem', '-m', '--primary-key=sku', '--key-type=string');

		const factory = await readFile(join(root, 'src/db/factories/CategoryFactory.ts'), 'utf8');

		expect(factory).toContain('tenant_id: tenantId');
		expect(factory).not.toContain('created_at');
		expect(factory).not.toContain('updated_at');

		const [file] = await readdir(join(root, 'src/db/migrations'));

		const migration = await readFile(join(root, `src/db/migrations/${file}`), 'utf8');

		expect(migration).toContain('table.text("sku").primary();');
		expect(migration).toContain(
			'table.unique(["tenant_id", "sku"], "inventory_items_tenant_id_sku_idx");',
		);
		expect(migration).toContain(
			'declare a foreign key on ["tenant_id", "inventory_item_id"] targeting ["tenant_id", "sku"]',
		);
	}));
