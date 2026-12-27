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

import { makeResourceCommand } from '#cli/scaffold/makeResource';

import {
	makeControllerCommand,
	makeMigrationCommand,
	scaffoldCommands,
} from '../../helpers/scaffoldCommands';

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

		await command('Invoice');
		const code = await readFile(join(root, 'src/models/Invoice.ts'), 'utf8');

		expect(code).toContain('from "@getstrata/framework/model"');
		expect(code).toContain('class Invoice extends defineModel({');
		expect(code).toContain('table: "invoices"');
		expect(code).toContain('id: field.number()');
		expect(code).toContain('export class Invoice');
		expect(code).not.toContain('primaryKey:');
		expect(code).not.toContain('defineTable');
		expect(code).toContain('static $fillable = [] as const');
		expect(code).toContain('static $timestamps = false');
		expect(existsSync(join(root, 'src/db/migrations'))).toBe(false);
	}));

test('make:model supports nested names and explicit table/string key metadata', () =>
	workspace(async (root, command) => {
		await command(
			'Billing/Invoice',
			'--table=billing_document',
			'--primary-key=invoice_id',
			'--key-type=string',
		);
		const code = await readFile(join(root, 'src/models/Billing/Invoice.ts'), 'utf8');

		expect(code).toContain('class BillingInvoice extends defineModel({');
		expect(code).toContain('invoice_id: field.string()');
		expect(code).toContain('table: "billing_document"');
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

		await command('Sheep', '--table=flock');
		expect(await readFile(join(root, 'src/models/Sheep.ts'), 'utf8')).toContain('table: "flock"');
	}));

test('make:model with a seeder alone does not assume a migration or a name column', () =>
	workspace(async (root, command) => {
		await command('Warehouse', '--seeder');
		const seeder = await readFile(join(root, 'src/db/seeders/WarehouseSeeder.ts'), 'utf8');

		expect(seeder).toContain('export default async function WarehouseSeeder(');
		expect(seeder).toContain('_context: SeedContext');
		expect(seeder).not.toContain('firstOrCreate');
		expect(seeder).not.toContain('models/Warehouse');
	}));

test('make:model bundles nested companions with an inferred record and matching string key', () =>
	workspace(async (root, command) => {
		await command('Shop/Product', '-mfs', '--primary-key=sku', '--key-type=string');
		const read = (file: string) => readFile(join(root, 'src', file), 'utf8');

		expect(await read('models/Shop/Product.ts')).toContain('static $fillable = ["sku", "name"]');
		const factory = await read('db/factories/Shop/ProductFactory.ts');

		expect(factory).toContain('ShopProduct } from "../../../models/Shop/Product.ts"');
		expect(factory).toContain('type ShopProductRecord = ModelAttributes<ShopProduct>;');
		expect(await read('db/seeders/Shop/ProductSeeder.ts')).toContain('function ProductSeeder(');
		const migrations = await readdir(join(root, 'src/db/migrations'));

		expect(migrations).toEqual([expect.stringMatching(/^\d{14}_create_shop_products\.ts$/)]);
		const schema = await read(`db/migrations/${migrations[0]}`);

		expect(schema).toContain('schema.create("shop_products", (table) => {');
		expect(schema).toContain('table.text("sku").primary();');
		expect(schema).toContain('table.string("name", 255);');
		expect(schema).toContain('table.timestamps();');
		expect(schema).not.toContain('tenant_id');
		expect(schema).toContain('schema.dropIfEmpty("shop_products");');
	}));

test('make:model reads tenancy from the definition, however it is written', () =>
	workspace(async (root, command) => {
		await mkdir(join(root, 'src'), { recursive: true });
		await writeFile(
			join(root, 'src/app.ts'),
			'const tenancy = "rls" as const;\nexport default { auth: {}, tenancy };',
		);
		await command('Invoice', '-m');
		const [file] = await readdir(join(root, 'src/db/migrations'));

		expect(await readFile(join(root, `src/db/migrations/${file}`), 'utf8')).toContain(
			'schema.createTenantTable("invoices"',
		);
	}));

test('make:model honors RLS for a bundled migration and excludes untrusted tenant assignment', () =>
	workspace(async (root, command) => {
		await mkdir(join(root, 'src/config'), { recursive: true });
		await writeFile(join(root, 'src/app.ts'), 'export default {auth:{},tenancy:"rls"};');
		for (const option of [
			'--primary-key=tenant_id',
			'--table=MixedCase',
			`--table=${'x'.repeat(64)}`,
		]) {
			await expect(command('Invoice', '-m', option)).rejects.toThrow(/RLS|PostgreSQL/);
		}

		expect((await readdir(join(root, 'src'))).sort()).toEqual(['app.ts', 'config']);
		await command('Invoice', '--migration', '--factory', '--seeder');
		const model = await readFile(join(root, 'src/models/Invoice.ts'), 'utf8');

		expect(model).toContain('id: field.number(),\n    tenant_id: field.number(),');
		expect(model).toContain('static $fillable = ["name"]');
		const [file] = await readdir(join(root, 'src/db/migrations'));

		const migration = await readFile(join(root, `src/db/migrations/${file}`), 'utf8');

		expect(migration).toContain('schema.createTenantTable("invoices", (table) => {');
		expect(migration).toContain('table.id();');
		// The method adds the tenant column, its default and the unique key.
		expect(migration).not.toContain('tenant_id");');
		expect(migration).not.toContain('table.unique(');
		expect(migration).toContain('schema.dropIfEmpty("invoices");');
	}));

test('make:model rejects duplicate flags before writing files', () =>
	workspace(async (root, command) => {
		await mkdir(join(root, 'src/config'), { recursive: true });
		await expect(command('Product', '-f', '--factory')).rejects.toThrow('duplicate');
		await expect(command('Product', 'Other')).rejects.toThrow('one model name');
		expect(await readdir(join(root, 'src'))).toEqual(['config']);
	}));

test('a late seeder collision rolls back all new files and preserves application code', () =>
	workspace(async (root, command) => {
		const seeder = join(root, 'src/db/seeders/ProductSeeder.ts');

		await mkdir(join(root, 'src/db/seeders'), { recursive: true });
		await writeFile(seeder, '// custom');
		await expect(command('Product', '-mfs')).rejects.toThrow('Seeder already exists');
		expect(await readFile(seeder, 'utf8')).toBe('// custom');
		expect((await readdir(join(root, 'src'), { recursive: true })).sort()).toEqual([
			'db',
			'db/seeders',
			'db/seeders/ProductSeeder.ts',
		]);
	}));

for (const gone of ['-c', '--controller', '--resource']) {
	test(`make:model writes no controller for ${gone}`, () =>
		workspace(async (_root, command) => {
			await expect(command('Lead', gone)).rejects.toThrow('option');
		}));
}

test('make:controller writes an empty class, or empty resource actions with --resource', () =>
	workspace(async (root) => {
		await makeControllerCommand('Report');
		expect(await readFile(join(root, 'src/http/controllers/ReportController.ts'), 'utf8')).toBe(
			'export class ReportController {}\n',
		);
		await makeControllerCommand('ProductController', '--resource');
		const path = join(root, 'src/http/controllers/ProductController.ts');

		const source = await readFile(path, 'utf8');

		await writeFile(path, new Bun.Transpiler({ loader: 'ts' }).transformSync(source));
		const { ProductController } = await import(path);

		const controller = new ProductController();

		for (const name of ['index', 'store', 'show', 'update', 'destroy'] as const) {
			expect(controller[name]().status).toBe(501);
		}
	}));

test('every scaffold command reports its output relative to the application root', () =>
	workspace(async (root) => {
		await mkdir(join(root, 'src/config'), { recursive: true });
		await writeFile(
			join(root, 'src/app.ts'),
			'export default {auth:{},tenancy:"none",frontend:"react"};',
		);
		const argumentsFor: Record<string, string[]> = {
			'make:listener': ['WidgetShipped', '--event', 'widgets.shipped'],
			'make:view': ['widgets/show'],
			'make:module': ['Gadget'],
			'make:model': ['Widget', '-m'],
			'make:factory': ['Widget'],
			'make:observer': ['Widget'],
			'make:migration': ['create_parts'],
			'make:language': ['de'],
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
			() => command('Category', '-mfs'),
			() => command('Store/Item', '--table=categories', '-m'),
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

test('a create migration reserves its table across generators and timestamps', () =>
	workspace(async (root, command) => {
		await command('Order', '-m');
		await expect(makeMigrationCommand('create_orders')).rejects.toThrow('create_orders.ts');
		const directory = join(root, 'src/db/migrations');

		await writeFile(join(directory, '0003_create_tags.ts'), 'throw Error("do not import");');
		await expect(command('Tag', '-m')).rejects.toThrow('0003_create_tags.ts');
		expect(await readdir(directory)).toHaveLength(2);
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
		await writeFile(join(root, 'src/app.ts'), 'export default {auth:{},tenancy:"rls"};');
		await command('Category', '--factory');
		await command('InventoryItem', '-m', '--primary-key=sku', '--key-type=string');

		const factory = await readFile(join(root, 'src/db/factories/CategoryFactory.ts'), 'utf8');

		expect(factory).toContain('tenant_id: tenantId');
		expect(factory).not.toContain('created_at');
		expect(factory).not.toContain('updated_at');

		const [file] = await readdir(join(root, 'src/db/migrations'));

		const migration = await readFile(join(root, `src/db/migrations/${file}`), 'utf8');

		expect(migration).toContain('table.text("sku").primary();');
		expect(migration).toContain('schema.createTenantTable("inventory_items", (table) => {');
		expect(migration).toContain(
			'declare a foreign key on ["tenant_id", "inventory_item_id"] targeting ["tenant_id", "sku"]',
		);
	}));
