import { describe, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseFields, takeOption } from '#cli/scaffold/fields';
import { makeMigrationCommand } from '#cli/scaffold/makeMigration';
import { makeModelCommand } from '#cli/scaffold/makeModel';
import { makeModuleCommand } from '#cli/scaffold/makeModule';
import { makeResourceCommand } from '#cli/scaffold/makeResource';
import { migrationColumns, requestRules } from '#cli/scaffold/renderFields';

import { writeSourceTsconfig } from '../../helpers/sourceTsconfig';

import { captureConsole } from './helpers';

async function workspace(
	run: (read: (path: string) => Promise<string>) => Promise<void>,
	rls = true,
) {
	const directory = await mkdtemp(join(tmpdir(), 'strata-fields-'));

	const previous = process.cwd();

	const captured = captureConsole();

	try {
		await writeSourceTsconfig(join(directory, 'tsconfig.json'));
		process.chdir(directory);

		await mkdir('src/routes', { recursive: true });
		await writeFile('src/routes/api.ts', 'export default defineRoutes({});\n');

		if (rls) {
			await mkdir('src/config', { recursive: true });
			await writeFile(
				'src/app.ts',
				'export default { auth: {}, frontend: "react", tenancy: "rls" };',
			);
		}

		await run((path) => readFile(path, 'utf8'));
	} finally {
		process.chdir(previous);
		captured.restore();
		await rm(directory, { recursive: true, force: true });
	}
}

async function migration(suffix: string) {
	const [file] = (await readdir('src/db/migrations')).filter((name) => name.endsWith(suffix));

	return readFile(`src/db/migrations/${file}`, 'utf8');
}

describe('the field grammar', () => {
	test('reads types, nullability, modifiers and relations', () => {
		expect(
			parseFields('name:string, published_at:timestamp?,sku:string:unique,shop:belongsTo'),
		).toEqual([
			{ name: 'name', type: 'string', nullable: false, unique: false, index: false },
			{ name: 'published_at', type: 'timestamp', nullable: true, unique: false, index: false },
			{ name: 'sku', type: 'string', nullable: false, unique: true, index: false },
			{
				name: 'shop_id',
				type: 'integer',
				nullable: false,
				unique: false,
				index: false,
				belongsTo: 'shop',
			},
		]);
		expect(parseFields('owner:belongsTo?:index')).toEqual([
			expect.objectContaining({ name: 'owner_id', nullable: true, index: true }),
		]);
	});

	for (const [value, message] of [
		['', 'at least one field'],
		['name', 'has no type'],
		['name:varchar', 'Valid types: string, text, integer'],
		['name:string:primary', 'Valid modifiers: unique, index'],
		['name:string:unique:index', 'one of :unique or :index'],
		['name:string:index:index', 'one of :unique or :index'],
		['flag:boolean:unique', 'cannot be unique'],
		['name:string,name:text', 'declared twice'],
		['shop_id:integer,shop:belongsTo', 'declared twice'],
		['id:integer', 'reserved'],
		['created_at:timestamp', 'reserved'],
		['updated_at:timestamp', 'reserved'],
		['deleted_at:timestamp', 'reserved'],
		['tenant_id:integer', 'reserved'],
		['tenant:belongsTo', 'reserved'],
		['Name:string', 'lowercase identifier'],
		['na me:string', 'lowercase identifier'],
		['a";drop:string', 'lowercase identifier'],
		['constructor:string', 'lowercase identifier'],
		[`${'a'.repeat(64)}:string`, '63-character'],
	] as const) {
		test(`rejects ${JSON.stringify(value)}`, () => {
			expect(() => parseFields(value)).toThrow(message);
		});
	}

	test('reserves the chosen primary key', () => {
		expect(() => parseFields('sku:string', 'sku')).toThrow('reserved');
	});

	test('takes --fields once, with a value', () => {
		expect(takeOption(['A', '--fields', 'x:text', '-a'], '--fields')).toEqual({
			value: 'x:text',
			rest: ['A', '-a'],
		});
		expect(() => takeOption(['--fields=a:text', '--fields=b:text'], '--fields')).toThrow(
			'only once',
		);
		for (const args of [['--fields'], ['--fields='], ['--fields', '--crud']]) {
			expect(() => takeOption(args, '--fields')).toThrow('needs a value');
		}
	});
});

test('references and unique constraints follow the parent key and tenancy', () => {
	const relation = (key: string, column: 'integer' | 'text', tenant: boolean) => ({
		method: 'shop',
		related: {
			className: 'Shop',
			file: '/s.ts',
			table: 'shops',
			key,
			keyType: column === 'integer' ? ('number' as const) : ('string' as const),
			column,
			accountDirectory: false,
			...(tenant ? { tenantColumn: 'tenant_id' } : {}),
		},
	});

	const spec = {
		name: 'shop_id',
		type: 'integer',
		nullable: false,
		unique: true,
		index: false,
	} as const;

	expect(migrationColumns([{ ...spec, relation: relation('id', 'integer', true) }], true)).toEqual([
		'table.foreignId("shop_id", "integer").constrainedToTenant("shops");',
		'table.unique(["tenant_id", "shop_id"]);',
	]);
	// A parent without a tenant column is shared: nothing to scope the reference to.
	expect(
		migrationColumns([{ ...spec, relation: relation('id', 'integer', false) }], false),
	).toEqual([
		'table.foreignId("shop_id", "integer").constrained("shops");',
		'table.unique("shop_id");',
	]);
	expect(
		migrationColumns([{ ...spec, type: 'text', relation: relation('code', 'text', true) }], true),
	).toEqual([
		'table.text("shop_id");',
		'table.foreignKey(["tenant_id", "shop_id"], "shops", ["tenant_id", "code"]);',
		'table.unique(["tenant_id", "shop_id"]);',
	]);
	expect(
		migrationColumns([{ ...spec, relation: relation('number', 'integer', false) }], false),
	).toEqual([
		'table.integer("shop_id");',
		'table.foreignKey(["shop_id"], "shops", ["number"]);',
		'table.unique("shop_id");',
	]);
});

test('one --fields list drives the model, migration, requests, presenter, factory and test', () =>
	workspace(async (read) => {
		await makeModelCommand('Shop', '-a', '--fields=code:string:unique');
		await makeModelCommand(
			'Product',
			'-a',
			'--fields',
			'price:decimal,on_sale:boolean?,shop:belongsTo,photo:binary?',
		);
		const model = await read('src/models/Product.ts');

		expect(model).toContain('import { Shop } from "./Shop.ts";');
		expect(model).toContain('on_sale: field.nullable(field.boolean()),');
		expect(model).toContain('return this.belongsTo(Shop, "shop_id");');
		// A binary column cannot arrive in a JSON request.
		expect(model).not.toContain('"photo"');
		expect(await migration('_create_products.ts')).toContain(
			'table.foreignId("shop_id", "integer").constrainedToTenant("shops");',
		);
		const update = await read('src/http/requests/UpdateProductRequest.ts');

		expect(update).toContain('rule.decimal(0, 6)');
		expect(update).toContain('rule.pattern(/^[+-]?[0-9]{1,14}(?:[.]|$)/)');
		expect(await migration('_create_products.ts')).toContain('table.decimal("price", 20, 6);');
		expect(update).toContain('on_sale: [rule.sometimes(), rule.nullable(), rule.boolean()],');
		expect(await read('src/http/resources/ProductResource.ts')).not.toContain('photo');
		const factory = await read('src/db/factories/ProductFactory.ts');

		expect(factory).toContain('shopId: number');
		expect(factory).toContain('photo: null,');
		const feature = await read('tests/feature/ProductResource.test.ts');

		// The parent the reference needs, made by its own factory.
		expect(feature).toContain('createShopFactory(workspace).create()');
		expect(feature).toContain('price: "19.990000",');
		expect(feature).toContain('shop_id: shop1,');
		expect(await read('src/db/seeders/ProductSeeder.ts')).toContain('await Shop.query().first()');
	}));

test('a parent without a factory is created from its required columns', () =>
	workspace(async (read) => {
		await makeModuleCommand('Region', '--fields=code:string');
		await makeModelCommand('Depot', '--fields=region:belongsTo,opened:date');
		await makeResourceCommand('Crate', '--crud', '--fields=depot:belongsTo');
		const feature = await read('tests/feature/CrateResource.test.ts');

		expect(feature).toContain('Region.create({}, { code: crypto.randomUUID() })');
		expect(feature).toContain('Depot.create({}, { opened: "2026-01-02", region_id: region1 })');
	}, false));

test('a request has no rule for bytes beyond their presence', () => {
	expect(parseFields('data:binary').map((spec) => requestRules(spec, false))).toEqual([
		['rule.required()'],
	]);
});

test('a nullable relation is left empty and a required binary column has a factory value', () =>
	workspace(async (read) => {
		await makeModelCommand('Shop', '-a', '--fields=code:string');
		await makeModelCommand('Product', '-a', '--fields=label:string,shop:belongsTo?');
		expect(await read('src/db/factories/ProductFactory.ts')).toContain('shop_id: null,');
		expect(await read('tests/feature/ProductResource.test.ts')).toContain('shop_id: null,');
		await makeModelCommand('Scan', '-f', '--fields=image:binary');
		expect(await read('src/db/factories/ScanFactory.ts')).toContain('image: new Uint8Array([1])');
	}));

test('a parent factory is given the ids of its own parents', () =>
	workspace(async (read) => {
		await makeModelCommand('Shop', '-a', '--fields=code:string');
		await makeModelCommand('Aisle', '-a', '--fields=shop:belongsTo');
		await makeModelCommand('Item', '-a', '--fields=aisle:belongsTo');
		expect(await read('tests/feature/ItemResource.test.ts')).toContain(
			'createAisleFactory(workspace, shop1).create()',
		);
	}));

test('a relation needs a parent with a number or string key', () =>
	workspace(async () => {
		await mkdir('src/models', { recursive: true });
		await writeFile(
			'src/models/Flag.ts',
			`import { defineModel, field } from "#core/database/model";

export class Flag extends defineModel({ table: "flags", fields: { id: field.boolean() } }) {}
`,
		);
		await expect(makeModelCommand('Product', '--fields=flag:belongsTo')).rejects.toThrow(
			'no number or string primary key',
		);
	}));

test('make:migration refuses a table name PostgreSQL would truncate', () =>
	workspace(async () => {
		await expect(makeMigrationCommand(`create_${'a'.repeat(64)}`)).rejects.toThrow('63-byte');
	}));

test('without --fields an update is partial too, and a string is as long', () =>
	workspace(async (read) => {
		await makeResourceCommand('Widget', '--crud');
		await makeModuleCommand('Gadget');
		expect(await read('src/http/requests/UpdateWidgetRequest.ts')).toContain(
			'name: [rule.sometimes(), rule.required(), rule.string(), rule.maxLength(255)],',
		);
		expect(await read('src/modules/gadget/http/requests/UpdateGadgetRequest.ts')).toContain(
			'name: [rule.sometimes(), rule.required(), rule.string(), rule.maxLength(255)],',
		);
		expect(await read('src/http/requests/StoreWidgetRequest.ts')).toContain(
			'name: [rule.required(), rule.string(), rule.maxLength(255)],',
		);
	}, false));

test('a reference takes the name and column type of the parent key', () =>
	workspace(async (read) => {
		await mkdir('src/models', { recursive: true });
		await mkdir('src/db/migrations', { recursive: true });
		const parent = async (name: string, key: string, field: string, create: string) => {
			await writeFile(
				`src/models/${name}.ts`,
				`import { defineModel, field } from "#core/database/model";

export class ${name} extends defineModel({
  table: "${name.toLowerCase()}s",
  primaryKey: "${key}",
  fields: { ${key}: field.${field}() },
}) {}
`,
			);
			await writeFile(`src/db/migrations/1_${name.toLowerCase()}.ts`, create);
		};

		await parent(
			'Country',
			'code',
			'string',
			'schema.create("countrys", (t) => { t.string("code", 2).primary(); });',
		);
		await parent(
			'Token',
			'id',
			'string',
			'schema.create("tokens", (t) => { t.uuid("id").primary(); });',
		);
		await parent(
			'Ledger',
			'id',
			'string',
			'db.unsafe("CREATE TABLE ledgers (\\n    id BIGSERIAL PRIMARY KEY)");',
		);
		await parent('Entry', 'id', 'string', 'schema.create("entrys", (t) => { t.bigId(); });');
		await makeModelCommand(
			'Item',
			'-a',
			'--fields=country:belongsTo,token:belongsTo,ledger:belongsTo,entry:belongsTo?',
		);
		const created = await migration('_create_items.ts');

		for (const line of [
			'table.text("country_id");',
			'table.uuid("token_id");',
			'table.foreignId("ledger_id").constrained("ledgers");',
			'table.foreignId("entry_id").nullable().constrained("entrys");',
			'table.foreignKey(["country_id"], "countrys", ["code"]);',
			'table.foreignKey(["token_id"], "tokens", ["id"]);',
		]) {
			expect(created).toContain(line);
		}

		const model = await read('src/models/Item.ts');

		expect(model).toContain('ledger_id: field.string(),');
		const factory = await read('src/db/factories/ItemFactory.ts');

		for (const parameter of ['countryId: string', 'tokenId: string', 'ledgerId: string']) {
			expect(factory).toContain(parameter);
		}

		expect(await read('src/http/requests/StoreItemRequest.ts')).toContain(
			'ledger_id: [rule.required(), rule.bigint(1n)]',
		);
		const feature = await read('tests/feature/ItemResource.test.ts');

		expect(feature).toContain('.get("code");');
		// The database numbers the ledger; the other keys are the caller's.
		expect(feature).toContain('Ledger.create({}, {})');
		expect(feature).toContain('Token.create({}, { id: crypto.randomUUID() })');
	}, false));

test('a key no reference can match is refused by name', () =>
	workspace(async () => {
		await mkdir('src/models', { recursive: true });
		await mkdir('src/db/migrations', { recursive: true });
		await writeFile(
			'src/models/Stamp.ts',
			`import { defineModel, field } from "#core/database/model";

export class Stamp extends defineModel({ table: "stamps", fields: { id: field.string() } }) {}
`,
		);
		await expect(makeModelCommand('Item', '--fields=stamp:belongsTo')).rejects.toThrow(
			'cannot reference Stamp.id: no migration creates stamps',
		);
		await writeFile(
			'src/db/migrations/1_stamps.ts',
			'schema.create("stamps", (t) => { t.timestamp("id").primary(); });',
		);
		await expect(makeModelCommand('Item', '--fields=stamp:belongsTo')).rejects.toThrow(
			'cannot reference Stamp.id',
		);
		await writeFile(
			'src/db/migrations/1_stamps.ts',
			'schema.create("stamps", (t) => { t.id(); });',
		);
		await expect(makeModelCommand('Item', '--fields=stamp:belongsTo')).rejects.toThrow(
			'declared field.string() but its column is integer. Declare it field.number().',
		);
	}));

test('only a factory a generator wrote is called, and only while it keeps that shape', () =>
	workspace(async (read) => {
		await makeModelCommand('Shop', '-a', '--fields=name:string');
		const factory = await read('src/db/factories/ShopFactory.ts');

		expect(factory).toContain('// strata:factory {"tenant":false,"parents":[]}\nexport function');
		const calls = async (name: string, source: string) => {
			await writeFile('src/db/factories/ShopFactory.ts', source);
			await makeModelCommand(name, '-a', '--fields=shop:belongsTo');

			return (await read(`tests/feature/${name}Resource.test.ts`)).includes('createShopFactory');
		};

		expect(await calls('Kept', factory)).toBe(true);
		// Hand-written, like the starter's user factory.
		expect(
			await calls('Plain', 'export async function createShopFactory(password: string) {}\n'),
		).toBe(false);
		// The signature changed under the marker.
		expect(
			await calls(
				'Reshaped',
				factory.replace('createShopFactory()', 'createShopFactory(a: string)'),
			),
		).toBe(false);
	}, false));

test('tenant isolation comes from the policy, and accounts are referenced across tenants', () =>
	workspace(async () => {
		await mkdir('src/models', { recursive: true });
		await mkdir('src/db/migrations', { recursive: true });
		const parent = async (name: string, table: string, policy: string) => {
			await writeFile(
				`src/models/${name}.ts`,
				`import { defineModel, field } from "#core/database/model";

export class ${name} extends defineModel({
  table: "${table}",
  fields: { id: field.number(), tenant_id: field.number() },
}) {}
`,
			);
			await writeFile(
				`src/db/migrations/1_${table}.ts`,
				`schema.create("${table}", (t) => { t.id(); t.integer("tenant_id"); });\n${policy}`,
			);
		};

		await parent('User', 'users', 'db.unsafe("ALTER TABLE users FORCE ROW LEVEL SECURITY");');
		await parent('Shared', 'shareds', '');
		await parent(
			'Isolated',
			'isolateds',
			'db.unsafe("ALTER TABLE isolateds FORCE ROW LEVEL SECURITY");',
		);
		await parent(
			'Custom',
			'customs',
			`db.unsafe("ALTER TABLE customs FORCE ROW LEVEL SECURITY");\ndb.unsafe("COMMENT ON POLICY p ON customs IS 'strata:tenant-column=workspace_id'");`,
		);
		await makeModelCommand(
			'Item',
			'-m',
			'--fields=user:belongsTo,shared:belongsTo,isolated:belongsTo,custom:belongsTo',
		);
		const created = await migration('_create_items.ts');

		for (const line of [
			'table.foreignId("user_id", "integer").constrained("users");',
			// It has the tenant column, so the reference stays inside the tenant.
			'.constrainedToTenant("shareds");',
			'.constrainedToTenant("isolateds");',
			'.constrainedToTenant("customs", "tenant_id", "workspace_id");',
		]) {
			expect(created).toContain(line);
		}
	}, true));

test('a default reaches the column, the factory, the requests and the test', () =>
	workspace(async (read) => {
		await makeModelCommand(
			'Item',
			'-a',
			"--fields=stock:integer=007,active:boolean=false,status:string=it's:on:index,price:decimal=9.5,meta:json={},opens:timestamp=2026-01-02T03:04:05Z,note:text?=none",
		);
		const created = await migration('_create_items.ts');

		for (const line of [
			'table.integer("stock").default(7);',
			'table.boolean("active").default(false);',
			'table.string("status", 255).default("it\'s:on");',
			'table.index("status");',
			'table.decimal("price", 20, 6).default("9.5");',
			'table.json("meta").default("{}");',
			'table.timestamp("opens").default("2026-01-02T03:04:05Z");',
			'table.text("note").nullable().default("none");',
		]) {
			expect(created).toContain(line);
		}

		const factory = await read('src/db/factories/ItemFactory.ts');

		for (const line of ['stock: 7,', 'active: false,', 'price: "9.500000",', 'note: "none",']) {
			expect(factory).toContain(line);
		}

		const store = await read('src/http/requests/StoreItemRequest.ts');

		expect(store).toContain(
			'stock: [\n    rule.sometimes(),\n    rule.required(),\n    rule.integer(',
		);
		expect(store).toContain('note: [rule.sometimes(), rule.nullable(), rule.string()],');
	}, false));

test('a default is read as the value of its type', () => {
	const values = parseFields(
		'a:float=-1.5,b:date=2026-01-02,c:uuid=A0000000-0000-4000-8000-00000000000F,d:json=[1],e:text=x:y',
	).map((spec) => spec.default);

	expect(values).toEqual([
		-1.5,
		'2026-01-02',
		'a0000000-0000-4000-8000-00000000000f',
		'[1]',
		'x:y',
	]);
	expect(() => parseFields('a:float=x')).toThrow('is not a float default');
});

test('a default the column cannot hold is refused', () => {
	for (const field of [
		'n:integer=1.5',
		'n:integer=3000000000',
		'n:boolean=yes',
		'n:date=0000-01-01',
		'n:date=2026-02-30',
		'n:timestamp=2026-01-01',
		'n:decimal=1.0000001',
		'n:uuid=abc',
		'n:json={',
		'n:string=',
		'n:string=a\u0007',
		'n:binary=1',
		'n:integer=1:unique',
		'shop:belongsTo=1',
		'n:json={"__proto__":{"a":1}}',
		'n:json=[{"constructor":1}]',
		'n:timestamp=9999-12-31T23:59:59-14:00',
		'n:timestamp=0001-01-01T00:00:00+14:00',
		// An unreadable time is no instant at all: hour, minute, second, offset.
		'n:timestamp=2026-01-02T25:00:00Z',
		'n:timestamp=2026-01-02T23:61:00Z',
		'n:timestamp=2026-01-02T23:59:60Z',
		'n:timestamp=2026-01-02T23:59:59+99:99',
	]) {
		expect(() => parseFields(field)).toThrow();
	}
});

test('a relation may name its model, itself included, and prints the other side', () =>
	workspace(async (read) => {
		await makeModelCommand('User', '--fields=name:string');
		const log = spyOn(console, 'log').mockImplementation(() => {});

		const printed = () => log.mock.calls.join('\n');

		try {
			await makeModelCommand('Category', '-a', '--fields=parent:belongsTo:Category?');
			expect(printed()).toContain(
				'add to src/models/Category.ts:\n  children() { return this.hasMany(Category, "parent_id"); }',
			);
			expect(printed()).toContain('Then run: bun fmt src/models/Category.ts');
			await makeModelCommand('Post', '-m', '--fields=author:belongsTo:User');
			expect(printed()).toContain(
				'  import { Post } from "./Post.ts";\n  authorPosts() { return this.hasMany(Post, "author_id"); }',
			);
			log.mockClear();
			await makeMigrationCommand('add_editor_to_posts', '--fields=editor:belongsTo:User,n:integer');
			// Post imports User already, for author(); User does not import Post yet.
			expect(printed()).toContain(
				'For Post.editor(), add to src/models/Post.ts:\n  editor() { return this.belongsTo(User, "editor_id"); }',
			);
			expect(printed()).toContain(
				'  import { Post } from "./Post.ts";\n  editorPosts() { return this.hasMany(Post, "editor_id"); }',
			);
			expect(printed()).toContain('Then run: bun fmt src/models/Post.ts src/models/User.ts');
			// Once per file, however many relations need it.
			log.mockClear();
			await makeMigrationCommand(
				'add_reviewers_to_posts',
				'--fields=first:belongsTo:Category?,second:belongsTo:Category?',
			);
			expect(printed().split('import { Category }')).toHaveLength(2);
			// Its own table: no import of itself, and a name that `parent` has not taken.
			log.mockClear();
			await makeMigrationCommand('add_copy_to_categories', '--fields=copy_of:belongsTo:Category?');
			expect(printed()).toContain(
				'For Category.copyOf(), add to src/models/Category.ts:\n  copyOf() { return this.belongsTo(Category, "copy_of_id"); }\nFor the other side of Category.copyOf(), add to src/models/Category.ts:\n  copyOfCategories() { return this.hasMany(Category, "copy_of_id"); }',
			);
		} finally {
			log.mockRestore();
		}

		const model = await read('src/models/Category.ts');

		expect(model).toContain('return this.belongsTo(Category, "parent_id");');
		expect(model).not.toContain('import { Category }');
		const feature = await read('tests/feature/CategoryResource.test.ts');

		expect(feature).toContain('parent_id: null,');
		expect(feature).not.toContain('Category.create');
		await expect(makeModelCommand('Node', '--fields=parent:belongsTo:Node')).rejects.toThrow(
			'declare it parent:belongsTo:Node?',
		);
	}, false));

test('only a column that rows could not fill is warned about', () =>
	workspace(async () => {
		const warn = spyOn(console, 'warn').mockImplementation(() => {});

		try {
			await makeMigrationCommand('add_a_to_items', '--fields=a:integer,b:integer=0,c:integer?');
			expect(warn.mock.calls).toEqual([[expect.stringContaining('required column a ')]]);
		} finally {
			warn.mockRestore();
		}

		const created = await migration('_add_a_to_items.ts');

		expect(created).toContain('PostgreSQL refuses a required column');
		await makeMigrationCommand('add_b_to_items', '--fields=b:integer=0');
		expect(await migration('_add_b_to_items.ts')).not.toContain('PostgreSQL refuses');
	}, false));

test('an alter migration scopes unique and index to the tenant, and notes a required column', () =>
	workspace(async () => {
		await mkdir('src/models', { recursive: true });
		await writeFile(
			'src/models/Country.ts',
			`import { defineModel, field } from "#core/database/model";

export class Country extends defineModel({ table: "countries", fields: { id: field.number() } }) {}
`,
		);
		await makeMigrationCommand(
			'add_codes_to_items',
			'--fields=code:string:unique,rank:integer:index',
		);
		const scoped = await migration('_add_codes_to_items.ts');

		expect(scoped).toContain('table.unique(["tenant_id", "code"]);');
		expect(scoped).toContain('table.index(["tenant_id", "rank"]);');
		expect(scoped).toContain(
			'// PostgreSQL refuses a required column while the table holds rows: give it a\n    // .default(...) or make it nullable.\n    schema.table("items"',
		);
		// Its model has no tenant: the rows are shared.
		await makeMigrationCommand('add_codes_to_countries', '--fields=code:string?:unique');
		const shared = await migration('_add_codes_to_countries.ts');

		expect(shared).toContain('table.unique("code");');
		expect(shared).not.toContain('PostgreSQL refuses');
	}));

test('an alter migration of a tenant table pairs tenant columns though the model lists none', () =>
	workspace(async () => {
		await mkdir('src/models', { recursive: true });
		await mkdir('src/db/migrations', { recursive: true });
		await writeFile(
			'src/db/migrations/20260101000000_create_folders.ts',
			['folders', 'projects']
				.map((table) => `schema.createTenantTable("${table}", (table) => table.id());\n`)
				.join(''),
		);
		for (const [name, table] of [
			['Folder', 'folders'],
			['Project', 'projects'],
		]) {
			await writeFile(
				`src/models/${name}.ts`,
				`import { defineModel, field } from "#core/database/model";

export class ${name} extends defineModel({ table: "${table}", fields: { id: field.number() } }) {}
`,
			);
		}

		await makeMigrationCommand('add_project_to_folders', '--fields=project:belongsTo:Project?');

		expect(await migration('_add_project_to_folders.ts')).toContain(
			'.constrainedToTenant("projects")',
		);

		// A table whose migrations state another column has no tenant_id to pair.
		await writeFile(
			'src/db/migrations/20260102000000_create_orgs.ts',
			`schema.raw("ALTER TABLE orgs ENABLE ROW LEVEL SECURITY"); schema.raw("COMMENT ON POLICY p ON orgs IS 'strata:tenant-column=org_id'");`,
		);
		await writeFile(
			'src/models/Org.ts',
			`import { defineModel, field } from "#core/database/model";

export class Org extends defineModel({ table: "orgs", fields: { id: field.number() } }) {}
`,
		);
		await makeMigrationCommand('add_code_to_orgs', '--fields=code:string?:unique');
		expect(await migration('_add_code_to_orgs.ts')).not.toContain('tenant_id');
	}));

test('a parent is read from any way a migration declares it', () =>
	workspace(async (read) => {
		await mkdir('src/models', { recursive: true });
		await mkdir('src/db/migrations', { recursive: true });
		const parent = async (name: string, table: string, columns: string, migration?: string) => {
			await writeFile(
				`src/models/${name}.ts`,
				`import { defineModel, field } from "#core/database/model";

export class ${name} extends defineModel({
  table: "${table}",
  fields: { id: field.number()${columns} },
}) {}
`,
			);

			if (migration) {
				await writeFile(`src/db/migrations/1_${table}.ts`, migration);
			}
		};

		await parent('User', 'users', '', 'schema.create("users", (t) => { t.id(); });');
		// No migration: the model's tenant column is all there is to go by.
		await parent('Legacy', 'legacies', ', tenant_id: field.number()');
		await parent(
			'Helper',
			'helpers',
			'',
			'schema.createTenantTable("helpers", (t) => { t.foreignId("id", "integer"); });',
		);
		await parent(
			'Manual',
			'manuals',
			'',
			`db.unsafe("CREATE TABLE manuals (id SERIAL, workspace_id INT)");
db.unsafe("ALTER TABLE manuals FORCE ROW LEVEL SECURITY");
db.unsafe("COMMENT ON POLICY p ON manuals IS 'strata:tenant-column=workspace_id'");`,
		);
		// Its own parent is the account the test signs in with.
		await parent('Profile', 'profiles', ', user_id: field.number()');
		await makeModelCommand(
			'Item',
			'-a',
			'--fields=user:belongsTo,legacy:belongsTo,helper:belongsTo,manual:belongsTo,profile:belongsTo',
		);
		const created = await migration('_create_items.ts');

		for (const line of [
			'.constrainedToTenant("legacies");',
			'.constrainedToTenant("helpers");',
			'.constrainedToTenant("manuals", "tenant_id", "workspace_id");',
		]) {
			expect(created).toContain(line);
		}

		const feature = await read('tests/feature/ItemResource.test.ts');

		// The parent's account is made for it; the record's own is whoever signs in.
		expect(feature).toContain('Profile.create({}, { user_id: user4 })');
		expect(feature).not.toContain('user_id: user4,');
		expect(feature).not.toContain('User.create');
	}));

test('a numbered parent needs no migrations to be referenced', () =>
	workspace(async () => {
		await mkdir('src/models', { recursive: true });
		await writeFile(
			'src/models/Shop.ts',
			`import { defineModel, field } from "#core/database/model";

export class Shop extends defineModel({ table: "shops", fields: { id: field.number() } }) {}
`,
		);
		await makeModelCommand('Item', '-m', '--fields=shop:belongsTo');
		expect(await migration('_create_items.ts')).toContain('.constrained("shops");');
	}, false));

test('a reference to an account must name a member of the workspace', () =>
	workspace(async (read) => {
		await mkdir('src/models', { recursive: true });
		await writeFile(
			'src/models/User.ts',
			`import { defineModel, field } from "#core/database/model";

export class User extends defineModel({ table: "users", fields: { id: field.number() } }) {}
`,
		);
		const log = spyOn(console, 'log').mockImplementation(() => {});

		try {
			await makeModelCommand('Task', '-a', '--fields=author:belongsTo:User,editor:belongsTo:User?');
			const printed = log.mock.calls.join('\n');

			expect(printed).toContain('An account cannot be deleted while Task.author_id references it.');
			expect(printed).toContain('Deleting an account sets Task.editor_id to null.');
		} finally {
			log.mockRestore();
		}

		for (const action of ['Store', 'Update']) {
			const request = await read(`src/http/requests/${action}TaskRequest.ts`);

			expect(request).toContain('author_id: activeWorkspaceMember(),');
			expect(request).toContain('editor_id: activeWorkspaceMember(),');
		}

		const feature = await read('tests/feature/TaskResource.test.ts');

		for (const column of ['author_id', 'editor_id']) {
			expect(feature).toContain(`["${column}", 2_147_483_647],`);
		}

		const created = await migration('_create_tasks.ts');

		expect(created).toContain(
			'// Required: an account referenced here cannot be deleted while such a row exists.',
		);
		expect(created).toMatch(/foreignId\("author_id", "integer"\)\s*\.constrained\("users"\);/);
		expect(created).toMatch(
			/foreignId\("editor_id", "integer"\)\s*\.nullable\(\)\s*\.constrained\("users"\)\s*\.nullOnDelete\(\);/,
		);
	}));

test('without tenancy an account reference is an ordinary key', () =>
	workspace(async (read) => {
		await mkdir('src/models', { recursive: true });
		await writeFile(
			'src/models/User.ts',
			`import { defineModel, field } from "#core/database/model";

export class User extends defineModel({ table: "users", fields: { id: field.number() } }) {}
`,
		);
		await makeModelCommand('Task', '-a', '--fields=author:belongsTo:User?');

		expect(await read('src/http/requests/StoreTaskRequest.ts')).not.toContain('databaseRules');
		expect(await migration('_create_tasks.ts')).toMatch(
			/\.constrained\("users"\)\s*\.nullOnDelete\(\);/,
		);
	}, false));

test('every way of enabling row-level security keeps the reference in the tenant', () =>
	workspace(async () => {
		await mkdir('src/models', { recursive: true });
		await mkdir('src/db/migrations', { recursive: true });
		const parent = async (name: string, table: string, migration: string, columns = '') => {
			await writeFile(
				`src/models/${name}.ts`,
				`import { defineModel, field } from "#core/database/model";

export class ${name} extends defineModel({
  table: "${table}",
  fields: { id: field.number()${columns} },
}) {}
`,
			);
			await writeFile(
				`src/db/migrations/1_${table}.ts`,
				`schema.create("${table}", (t) => { t.id(); });\n${migration}`,
			);
		};

		const tenant = ', tenant_id: field.number()';

		const make = async (field: string) => {
			await makeModelCommand('Item', '-m', `--fields=${field}:belongsTo`);
			const created = await migration('_create_items.ts');

			await rm('src/models/Item.ts');

			for (const file of await readdir('src/db/migrations')) {
				if (file.endsWith('_create_items.ts')) {
					await rm(`src/db/migrations/${file}`);
				}
			}

			return created;
		};

		const forms = {
			loop: [
				'for (const table of ["loops"]) await db.unsafe(`ALTER TABLE $',
				'{table} FORCE ROW LEVEL SECURITY`);',
			].join(''),
			lower: 'db.unsafe("alter table lowers enable row level security, force row level security");',
			only: 'db.unsafe(`ALTER TABLE ONLY public."onlys" FORCE ROW LEVEL SECURITY`);',
		};

		for (const [name, sql] of Object.entries(forms)) {
			const model = `${name[0]?.toUpperCase()}${name.slice(1)}`;

			await parent(model, `${name}s`, sql, tenant);
			expect(await make(name)).toContain(`.constrainedToTenant("${name}s");`);
		}

		// Without the tenant column there is nothing to pair: refused, never a plain key.
		for (const [name, sql] of [
			['Hidden', forms.loop.replace('"loops"', '"hiddens"')],
			['Bare', 'db.unsafe("ALTER TABLE bares ENABLE ROW LEVEL SECURITY");'],
		] as const) {
			await parent(name, `${name.toLowerCase()}s`, sql);
			await expect(make(name.toLowerCase())).rejects.toThrow(
				`cannot tell whether ${name.toLowerCase()}s is tenant-isolated`,
			);
		}

		await parent(
			'Org',
			'orgs',
			`db.unsafe("COMMENT ON POLICY p ON orgs IS 'strata:tenant-column=org_id'");`,
		);
		expect(await make('org')).toContain('.constrainedToTenant("orgs", "tenant_id", "org_id");');
		// A comment marker inside a string hides nothing between it and the next one.
		await parent(
			'Note',
			'notes',
			`const a = "src/*"; db.unsafe("COMMENT ON POLICY p ON notes IS 'strata:tenant-column=org_id'"); const b = "docs/**/";`,
		);
		expect(await make('note')).toContain('.constrainedToTenant("notes", "tenant_id", "org_id");');
		// In a file that does not parse, a comment cannot be told from a call: refused.
		await parent('Draft', 'drafts', '// schema.createTenantTable("drafts", () => {});\n}');
		await expect(make('draft')).rejects.toThrow('src/db/migrations/1_drafts.ts applies');
		// Said shared, a table isolated without a tenant column takes a plain key.
		await parent(
			'Region',
			'regions',
			'db.unsafe("ALTER TABLE regions ENABLE ROW LEVEL SECURITY");\ndb.unsafe("CREATE POLICY open ON regions USING (true)");',
		);
		await expect(make('region')).rejects.toThrow("COMMENT ON TABLE regions IS 'strata:shared';");
		await writeFile(
			'src/db/migrations/2_regions.ts',
			`db.unsafe("COMMENT ON TABLE regions IS 'strata:shared'");`,
		);
		expect(await make('region')).toContain('.constrained("regions");');
		// One with a tenant column stays in its workspace whatever the comment says.
		await parent(
			'Plot',
			'plots',
			`db.unsafe("COMMENT ON POLICY p ON plots IS 'strata:tenant-column=org_id'");\ndb.unsafe("COMMENT ON TABLE plots IS 'strata:shared'");`,
		);
		expect(await make('plot')).toContain('.constrainedToTenant("plots", "tenant_id", "org_id");');
		// A shared table created beside a loop: refused by its file, until a migration says so.
		const loop = 'for (const t of ["other"]) schema.createTenantTable(t, () => {});';

		await parent('Country', 'countries', loop);
		await expect(make('country')).rejects.toThrow('src/db/migrations/1_countries.ts applies');
		await expect(make('country')).rejects.toThrow(
			"\n  COMMENT ON TABLE countries IS 'strata:shared';",
		);
		await writeFile(
			'src/db/migrations/2_shared.ts',
			`db.unsafe("COMMENT ON TABLE countries IS 'strata:shared'");`,
		);
		expect(await make('country')).toContain('.constrained("countries");');
		// Row-level security named for another table says nothing about this one.
		await parent('Open', 'opens', 'schema.createTenantTable("others", () => {});');
		expect(await make('open')).toContain('.constrained("opens");');
	}));

test('a factory marker edited by hand is warned about, not parsed into a crash', () =>
	workspace(async (read) => {
		await makeModelCommand('Shop', '-a', '--fields=name:string');
		const factory = 'src/db/factories/ShopFactory.ts';

		const written = await read(factory);

		const warn = spyOn(console, 'warn').mockImplementation(() => {});

		try {
			for (const [index, marker] of [
				'{"tenant":',
				'null',
				'{"tenant":true,"parents":[1]}',
			].entries()) {
				await writeFile(
					factory,
					written.replace(/\/\/ strata:factory .*/, `// strata:factory ${marker}`),
				);
				warn.mockClear();
				await makeModelCommand(`Item${index}`, '-a', '--fields=shop:belongsTo');

				expect(warn.mock.calls.join()).toContain(factory);
				expect(await read(`tests/feature/Item${index}Resource.test.ts`)).not.toContain(
					'createShopFactory',
				);
			}
		} finally {
			warn.mockRestore();
		}
	}));

test('a refused JSON default says why', () => {
	expect(() => parseFields('data:json={"constructor":1}')).toThrow(
		'is not a json default for data. A JSON default may not have the key constructor.',
	);
	expect(() => parseFields('data:json={')).toThrow(/is not a json default for data\. .*JSON/);
});

test('a JSON default is written as an escaped literal', () =>
	workspace(async (read) => {
		await makeModelCommand('Note', '-a', '--fields=meta:json={"mark":"a\u202eb"}');

		for (const file of ['src/db/factories/NoteFactory.ts', 'src/db/seeders/NoteSeeder.ts']) {
			expect(await read(file)).toContain('a\\u202eb');
		}
	}));

test('a relation needs its model, and a method name that is free', () =>
	workspace(async () => {
		await expect(makeModelCommand('Product', '--fields=shop:belongsTo')).rejects.toThrow(
			'bun strata make:model Shop -a',
		);
		await makeModelCommand('Save', '--fields=label:string');
		await expect(makeModelCommand('Product', '--fields=save:belongsTo')).rejects.toThrow(
			'collides with a model method or column',
		);
		await makeModelCommand('Admin/Shop', '--fields=label:string');
		await makeModelCommand('Shop', '--fields=label:string');
		await mkdir('src/modules/x/models', { recursive: true });
		await writeFile(
			'src/modules/x/models/Shop.ts',
			(await readFile('src/models/Shop.ts', 'utf8')).replace('"shops"', '"x_shops"'),
		);
		await expect(makeModelCommand('Product', '--fields=shop:belongsTo')).rejects.toThrow(
			'shop:belongsTo is ambiguous',
		);
	}));

test('--fields is refused where a generator could not honour it', () =>
	workspace(async () => {
		await expect(makeResourceCommand('Product', '--fields=a:text')).rejects.toThrow(
			'requires --crud',
		);
		await expect(makeModelCommand('Product', '--resource', '--fields=a:text')).rejects.toThrow(
			'make:model -a',
		);
		for (const run of [
			() => makeModelCommand('Product', '-a', '--fields=photo:binary'),
			() => makeModuleCommand('Product', '--fields=photo:binary'),
		]) {
			await expect(run()).rejects.toThrow('required binary field photo');
		}

		await expect(makeMigrationCommand('tidy_products', '--fields=a:text')).rejects.toThrow(
			'states the table',
		);
		await expect(
			makeMigrationCommand(`add_a_to_${'x'.repeat(64)}`, '--fields=a:text'),
		).rejects.toThrow('Invalid table name');
		expect(await readdir('.')).not.toContain('tests');
	}));

test('the table of an alter migration follows the last "to" or "from"', () =>
	workspace(async () => {
		await makeMigrationCommand('add_ship_to_address_to_orders', '--fields=ship_to_address:text?');
		expect(await migration('_add_ship_to_address_to_orders.ts')).toContain(
			'schema.table("orders",',
		);
		await makeMigrationCommand(
			'remove_copied_from_id_from_orders',
			'--fields=copied_from_id:text?',
		);
		expect(await migration('_remove_copied_from_id_from_orders.ts')).toContain(
			'schema.table("orders",',
		);
	}));

test('make:migration infers the table and operation from its name', () =>
	workspace(async () => {
		await makeMigrationCommand('create_notes_table', '--fields=title:string:index');
		const created = await migration('_create_notes_table.ts');

		expect(created).toContain('table.index(["tenant_id", "title"]);');
		expect(created).toContain('schema.createTenantTable("notes", (table) => {');

		await makeMigrationCommand('add_body_to_notes', '--fields=body:text?,pinned:boolean');
		const added = await migration('_add_body_to_notes.ts');

		expect(added).toContain(
			'schema.table("notes", (table) => {\n      table.text("body").nullable();',
		);
		expect(added).toContain('table.dropColumn("pinned");');

		await makeMigrationCommand('drop_body_from_notes_table', '--fields=body:text?');
		const dropped = await migration('_drop_body_from_notes_table.ts');

		expect(dropped.indexOf('dropColumn("body")')).toBeLessThan(
			dropped.indexOf('table.text("body")'),
		);

		// Without --fields, only a create migration has something to write.
		await makeMigrationCommand('add_more_to_notes');
		expect(await migration('_add_more_to_notes.ts')).toContain('Implement the migration up step');
	}));

test('an added column of a shared table is not tenant scoped', () =>
	workspace(async () => {
		await makeModelCommand('Plan', '--fields=label:string');
		const model = await readFile('src/models/Plan.ts', 'utf8');

		await writeFile('src/models/Plan.ts', model.replace('    tenant_id: field.number(),\n', ''));
		await makeMigrationCommand('add_code_to_plans', '--fields=code:string:unique');
		expect(await migration('_add_code_to_plans.ts')).toContain('table.unique("code");');
	}));

test('a module shows another column when it has no name', () =>
	workspace(async (read) => {
		await mkdir('views', { recursive: true });
		await makeModuleCommand('Ticket', '--web', '--fields=title:string,due:date?');
		const directory = 'src/modules/ticket';

		expect(await read(`${directory}/models/Ticket.ts`)).toContain(
			'due: field.nullable(field.date()),',
		);
		expect(await read(`${directory}/resources.ts`)).toContain('serializeDate');
		const [view] = (await readdir('.', { recursive: true })).filter((path) =>
			path.endsWith('index.tsx'),
		);

		expect(await read(view ?? '')).toContain('String(record.title)');
		// The page is compared with a stored record, so a list that drops one fails.
		const feature = await read('tests/feature/TicketModule.test.ts');

		expect(feature).toContain('test("the page lists the records"');
		expect(feature).toMatch(/records: \[created\.json\]/);
	}));

const USER_MODEL = `import { defineModel, field } from "#core/database/model";

export class User extends defineModel({ table: "users", fields: { id: field.number() } }) {}
`;

describe('the owner of a record, the user relation to User', () => {
	for (const rls of [false, true]) {
		test(`is the signed-in user in a resource and a module${rls ? ' under RLS' : ''}`, () =>
			workspace(async (read) => {
				await mkdir('src/models', { recursive: true });
				await writeFile('src/models/User.ts', USER_MODEL);
				await writeFile('src/routes/web.ts', 'export default defineRoutes({});\n');
				await makeResourceCommand('Note', '--web', '--fields=title:string,user:belongsTo');
				await makeModuleCommand('memo', '--fields=title:string,user:belongsTo?');

				for (const [model, request, controller] of [
					[
						'src/models/Note.ts',
						'src/http/requests/StoreNoteRequest.ts',
						'src/http/controllers/NoteController.ts',
					],
					[
						'src/modules/memo/models/Memo.ts',
						'src/modules/memo/http/requests/StoreMemoRequest.ts',
						'src/modules/memo/http/controllers/MemoController.ts',
					],
				] as const) {
					expect(await read(model)).toContain('static $fillable = ["title"] as const;');
					expect(await read(request)).not.toContain('user_id');
					expect(await read(request.replace('Store', 'Update'))).not.toContain('user_id');
					expect(await read(controller)).toContain('.create(input, { user_id: user.id });');
					expect(await read(controller)).toContain('record.update(input);');
				}

				expect(await read('src/http/controllers/NoteWebController.ts')).toContain(
					'await ResourceModel.create(input, { user_id: user.id });',
				);
				expect(await read('resources/js/components/note-fields.tsx')).not.toContain('user_id');
				// The factory, which seeds and tests may call, still says whose the record is.
				expect(await read('src/db/factories/NoteFactory.ts')).toContain('user_id: userId');

				const feature = await read('tests/feature/NoteResource.test.ts');

				expect(feature).toContain('const stranger = (await app.user()).id;');
				expect(feature).toContain('.assertJson({ ...values, user_id: signedIn.id });');
				expect(feature).toContain('{ ...changes, user_id: stranger }');
				expect(feature).toContain('formData({ ...values, user_id: stranger })');
				// An edit that names another account leaves the owner as it was.
				expect(feature).toContain('formData({ ...changes, user_id: stranger })');

				if (!rls) {
					expect(feature).toMatch(
						/formData\(\{ \.\.\.changes, user_id: stranger \}\),\s+\)\s+\)\.assertRedirect\("\/notes"\);\s+\(await client\.get\(\["api\.notes\.show", \{ id \}\]\)\)\s+\.assertOk\(\)\s+\.assertJson\(\{ \.\.\.changes, user_id: signedIn\.id \}\);/,
					);
				}

				// So does an update through the API.
				expect(feature).toMatch(
					/client\.patch\([^;]+\{ \.\.\.changes, user_id: stranger \}[^;]+\.assertJson\(\{ \.\.\.changes, user_id: signedIn\.id \}\);/,
				);
				expect(feature).not.toContain('["user_id",');
				expect(await read('tests/feature/MemoModule.test.ts')).toContain(
					'{ ...values, user_id: stranger }',
				);
			}, rls));
	}

	test('cannot come from the route, nor be all a request would take', () =>
		workspace(async () => {
			await mkdir('src/models', { recursive: true });
			await writeFile('src/models/User.ts', USER_MODEL);
			await expect(
				makeResourceCommand('Note', '--crud', '--parent=User', '--fields=title:string'),
			).rejects.toThrow('would let the URL name the owner');
			await expect(
				makeResourceCommand('Note', '--crud', '--fields=user:belongsTo'),
			).rejects.toThrow('needs a field a request may set');
		}));
});

describe('decimal, enum and bigint fields', () => {
	test('are split at the commas outside their parentheses', () => {
		expect(
			parseFields('price:decimal(10, 2)=9.5,state:enum(draft,live)?=live,views:bigint=-007'),
		).toEqual([
			expect.objectContaining({ type: 'decimal', precision: 10, scale: 2, default: '9.5' }),
			expect.objectContaining({
				type: 'enum',
				values: ['draft', 'live'],
				nullable: true,
				default: 'live',
			}),
			expect.objectContaining({ type: 'bigint', default: '-7' }),
		]);
		expect(parseFields('ratio:decimal(2,2)=0.25:unique'.replace('=0.25:unique', '?'))).toEqual([
			expect.objectContaining({ precision: 2, scale: 2, nullable: true }),
		]);
	});

	for (const [value, message] of [
		['a:decimal(0,0)', 'not a precision'],
		['a:decimal(1001,2)', 'not a precision'],
		['a:decimal(4,5)', 'not a precision'],
		['a:decimal(10)', 'not a precision'],
		['a:decimal(x,2)', 'not a precision'],
		['a:decimal(4,2)=123.4', 'not a decimal default'],
		['a:decimal(4,2)=1.234', 'not a decimal default'],
		['a:enum', 'empty enum value'],
		['a:enum()', 'empty enum value'],
		['a:enum(x,,y)', 'empty enum value'],
		['a:enum(x,y,x)', 'lists the enum value x twice'],
		['a:enum(x,"y")', 'is not an enum value'],
		['a:enum(x,y)=z', 'not an enum default'],
		['a:enum(x,y):unique', 'cannot be unique'],
		['a:enum(x,y', 'Unknown field type'],
		['a:string(20)', 'takes nothing in parentheses'],
		['a:bigint=1.5', 'not a bigint default'],
		['a:bigint=9223372036854775808', 'not a bigint default'],
		['a:bigint=-9223372036854775809', 'not a bigint default'],
		['a:string=x(,b:integer', 'may not hold a comma'],
		['a:string=x(y,b:string=z)', 'may not hold a comma'],
		['a:string=x),b:integer', 'may not hold a comma'],
	] as const) {
		test(`rejects ${JSON.stringify(value)}`, () => {
			expect(() => parseFields(value)).toThrow(message);
		});
	}

	test('reach the migration, model, rules, presenter, pages and tests', () =>
		workspace(async (read) => {
			await writeFile('src/routes/web.ts', 'export default defineRoutes({});\n');
			await makeResourceCommand(
				'Offer',
				'--web',
				'--fields=price:decimal(5,2),state:enum(draft,live),views:bigint,total:decimal(3,3):unique',
			);

			const created = await migration('_create_offers.ts');

			for (const line of [
				'table.decimal("price", 5, 2);',
				'table.enum("state", ["draft", "live"]);',
				'table.bigInteger("views");',
			]) {
				expect(created).toContain(line);
			}

			expect(await read('src/models/Offer.ts')).toContain('state: field.string(),');
			const request = await read('src/http/requests/StoreOfferRequest.ts');

			expect(request).toContain('state: [rule.required(), rule.enum(["draft", "live"])],');
			expect(request).toMatch(
				/rule\.decimal\(0, 2\),\s+rule\.pattern\(\/\^\[\+-\]\?\[0-9\]\{1,3\}\(\?:\[\.\]\|\$\)\/\)/,
			);
			expect(request).toContain('views: [rule.required(), rule.bigint()],');
			expect(await read('src/http/resources/OfferResource.ts')).toContain(
				'schema: { type: "string", enum: ["draft", "live"] }',
			);
			expect(await read('resources/js/components/offer-fields.tsx')).toMatch(
				/name="state"\s+label=\{t\("State"\)\}\s+type="select"\s+options=\{\["draft", "live"\]\}\s+required/,
			);
			expect(await read('resources/js/components/field.tsx')).toContain('<select {...control}>');
			expect(await read('resources/js/components/field.tsx')).toContain(
				'{blank && <option value="">{t("Choose")}</option>}',
			);
			const feature = await read('tests/feature/OfferResource.test.ts');

			expect(feature).toContain('price: "19.99",');
			expect(feature).toContain('state: "draft",');
			expect(feature).toContain('state: "live",');
			// A unique decimal without a whole digit differs in its places alone.
			expect(feature).toContain('total: "0." + String(Math.floor(Math.random() * 1000))');
			expect(await read('src/db/factories/OfferFactory.ts')).toContain('price: "9.99"');
		}));
});

describe('the owner of a record, at the edges', () => {
	test('is kept beside the parent the route names', () =>
		workspace(async (read) => {
			await mkdir('src/models', { recursive: true });
			await writeFile('src/models/User.ts', USER_MODEL);
			await makeModelCommand('Offer', '-a', '--fields=name:string');
			await makeResourceCommand(
				'Comment',
				'--crud',
				'--parent=Offer',
				'--fields=body:string,user:belongsTo',
			);
			expect(await read('src/http/controllers/CommentController.ts')).toMatch(
				/\.create\(input, \{\s+offer_id: parent\.id,\s+user_id: user\.id,\s+\}\);/,
			);
		}));

	test('is only a reference to the users table', () =>
		workspace(async (read) => {
			await mkdir('src/models', { recursive: true });
			await writeFile(
				'src/models/Member.ts',
				USER_MODEL.replace('class User', 'class Member').replace('"users"', '"members"'),
			);
			await makeResourceCommand('Note', '--crud', '--fields=user:belongsTo:Member');
			expect(await read('src/models/Note.ts')).toContain(
				'static $fillable = ["user_id"] as const;',
			);
			expect(await read('src/http/controllers/NoteController.ts')).toContain('.create(input);');
		}, false));

	test('typed as a plain column is warned about', () =>
		workspace(async () => {
			const warn = spyOn(console, 'warn').mockImplementation(() => {});

			try {
				await makeResourceCommand('Note', '--crud', '--fields=user_id:integer');
				expect(warn.mock.calls).toEqual([[expect.stringContaining('user:belongsTo')]]);
				await makeModelCommand('Memo', '--fields=user_id:integer');
				expect(warn.mock.calls).toHaveLength(2);
			} finally {
				warn.mockRestore();
			}
		}, false));
});

test('the hint for a required column names the type as typed, and what a nullable owner means', () =>
	workspace(async () => {
		await mkdir('src/models', { recursive: true });
		await writeFile('src/models/User.ts', USER_MODEL);
		const warn = spyOn(console, 'warn').mockImplementation(() => {});

		try {
			await makeMigrationCommand(
				'add_things_to_items',
				'--fields=channel:enum(web,store),rate:decimal(4,2),user:belongsTo',
			);
			const [channel, rate, owner] = warn.mock.calls.map(([line]) => String(line));

			expect(channel).toContain('(channel:enum(web,store)=value)');
			expect(channel).toContain('(channel:enum(web,store)?)');
			expect(rate).toContain('(rate:decimal(4,2)=value)');
			expect(owner).toContain(
				'(user:belongsTo?): the rows the table already holds then have no owner',
			);
		} finally {
			warn.mockRestore();
		}
	}, false));

test('a parent without a factory gets a value its column accepts', () =>
	workspace(async (read) => {
		await makeModuleCommand(
			'Region',
			'--fields=state:enum(draft,live),area:decimal(5,2),people:bigint',
		);
		await makeResourceCommand('Crate', '--crud', '--fields=region:belongsTo');
		expect(await read('tests/feature/CrateResource.test.ts')).toContain(
			'Region.create({}, { state: "draft", area: "0", people: "0" })',
		);
	}, false));

test('a select offers no choice only where the column may be left or cleared', () =>
	workspace(async (read) => {
		await writeFile('src/routes/web.ts', 'export default defineRoutes({});\n');
		await makeResourceCommand(
			'Offer',
			'--web',
			'--fields=state:enum(a,b)=a,kind:enum(a,b),mood:enum(a,b)?=a',
		);
		const form = await read('resources/js/components/offer-fields.tsx');

		expect(form.match(/blank=\{false\}/g)).toHaveLength(1);
		expect(form).toMatch(/name="state"[^/]*blank=\{false\}/);
	}));

test('a bigint takes the whole signed 64-bit range', () => {
	expect(
		parseFields('a:bigint=9223372036854775807,b:bigint=-9223372036854775808').map(
			(spec) => spec.default,
		),
	).toEqual(['9223372036854775807', '-9223372036854775808']);
});

test('a default may hold parentheses in pairs', () => {
	expect(parseFields('a:string=x (y),b:integer').map((spec) => spec.default)).toEqual([
		'x (y)',
		undefined,
	]);
});

test('an encrypted field is a text column, with its keyed hash for unique and index', async () => {
	const fields = parseFields('passport:encrypted:unique,note:encrypted?');

	expect(migrationColumns(fields, true)).toEqual([
		'table.text("passport");',
		'table.string("passport_lookup", 64);',
		'table.text("note").nullable();',
		'table.unique(["tenant_id", "passport_lookup"]);',
	]);
	for (const [value, message] of [
		['passport:encrypted=x', 'takes no default'],
		['passport:encrypted:unique,passport_lookup:string', 'declared twice'],
		[`${'a'.repeat(60)}:encrypted:index`, '63-character limit'],
	] as const) {
		expect(() => parseFields(value)).toThrow(message);
	}

	await workspace(async (read) => {
		await makeModelCommand('Guest', '--fields=passport:encrypted:index,note:encrypted?');
		const model = await read('src/models/Guest.ts');

		expect(model).toContain('import { defineModel, encrypted, field }');
		expect(model).toContain('passport: encrypted({ lookup: "passport_lookup" }),');
		expect(model).toContain('note: encrypted().nullable(),');
	}, false);
});

test('a module with an encrypted field caches no response', async () => {
	await workspace(async (read) => {
		await makeModuleCommand('Guest', '--fields=passport:encrypted');
		expect(await read('src/modules/guest/routes.ts')).not.toContain('cache:');
	}, false);
});
