import { expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { reportModelDrift } from '#cli/commands/models';
import { existingModel } from '#cli/scaffold/existingModel';

import { runInEnvironment } from '../../helpers/commandLine';
import { writeFakeApplication } from '../../helpers/fakeApplication';
import { makeModelCommand, makeResourceCommand } from '../../helpers/scaffoldCommands';
import { writeSourceTsconfig } from '../../helpers/sourceTsconfig';

import { captureConsole } from './helpers';

const harness = resolve(import.meta.dir, '../../helpers/boundTableHarness.ts');

const column = (
	name: string,
	base: string,
	nullable = false,
	enumerated = false,
	more: { references?: string; hasDefault?: boolean; generated?: boolean } = {},
) => ({
	...more,
	name,
	type: base,
	base,
	nullable,
	enumerated,
});

const table = (name: string, columns: ReturnType<typeof column>[], readable = true) => ({
	name,
	rls: false,
	forced_rls: false,
	readable,
	columns,
	primary_key: ['id'],
	indexes: [],
	constraints: [],
});

const SHOP = `import { defineModel, field } from "@getstrata/framework/model";

export class Shop extends defineModel({
  table: "shops",
  fields: { id: field.number(), name: field.string() },
}) {}
`;

const PRODUCT = `import { defineModel, field } from "@getstrata/framework/model";
import { Shop } from "./Shop.ts";

export class Product extends defineModel({
  table: "products",
  fields: {
    id: field.number(),
    // The price keeps its comment.
    price: field.number(),
    shop_id: field.number(),
    settings: field.string(),
    gone: field.nullable(field.string()),
  },
  softDeletes: true,
}) {
  static $fillable = ["price", "shop_id"] as const;
  static $casts = { settings: "json" } as const;
  static $hidden = ["price"] as const;

  shop() {
    return this.belongsTo(Shop, "shop_id");
  }

  notARelation() {
    return this.shop().where({ name: "x" });
  }
}
`;

const PRODUCT_TABLE = table('products', [
	column('id', 'integer'),
	column('price', 'numeric'),
	column('shop_id', 'integer'),
	column('settings', 'jsonb'),
	column('added', 'timestamp with time zone', true),
	column('shape', 'point'),
]);

const SHOP_TABLE = table('shops', [column('id', 'integer'), column('name', 'text')]);

async function application(register = 'export const models = [Product, Shop];', extra = '') {
	const root = await mkdtemp(join(tmpdir(), 'strata-model-commands-'));

	await mkdir(join(root, 'src/models'), { recursive: true });
	await writeSourceTsconfig(join(root, 'tsconfig.json'));
	await writeFile(join(root, 'src/models/Shop.ts'), SHOP);
	await writeFile(join(root, 'src/models/Product.ts'), PRODUCT);
	const entry = join(root, 'src/app.ts');

	await writeFile(
		entry,
		`import { withBoundDatabase } from ${JSON.stringify(harness)};
import { UNOPENED_POSTGRES } from ${JSON.stringify(resolve(harness, '../isolatedPostgres.ts'))};
import { Product } from "./models/Product.ts";
import { Shop } from "./models/Shop.ts";
import { defineModel, field } from "@getstrata/framework/model";

${extra}
${extra ? 'export const models = [Product, Shop, Comment];' : register}

export const state = { tables: [], boots: [], fail: "", reads: [] };
export const auth = {};

export const migrations = {
  async readModels(environment, work) {
    state.reads.push(environment);
    if (state.fail === "boot") throw new TypeError("modules did not load\\nsecond line");
    return work({
      models: state.fail === "comparison" ? [new Proxy(Product, { get() { throw new TypeError("a model \\u001b[2J broke"); } })] : models,
      async execute({ params }) {
        if (state.fail === "diagnosed") {
          throw Object.assign(new Error('relation "a\\u001b[2J\\u202e" does not exist'), {
            code: "ERR_POSTGRES_SERVER_ERROR",
            errno: "42P01",
          });
        }
        if (state.fail === "catalog") {
          throw Object.assign(new Error("boom"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" });
        }
        return state.tables.filter((table) => params[0].includes(table.name));
      },
    });
  },
};

export async function boot(options) {
  state.boots.push(options);
  if (state.fail) throw new TypeError("confidential");
  return {
    models,
    context: { dispose() {} },
    invoke: (_, work) => withBoundDatabase(
      { definition: {
        main: UNOPENED_POSTGRES,
        models: models.filter((model) => typeof model === "function"),
      } },
      (database) => work({ database: {
        model: (model) => database.model(model),
        execute: async ({ params }) => state.tables.filter((table) => params[0].includes(table.name)),
      } }),
    ),
  };
}
`,
	);

	await writeFakeApplication(root, 'src/app.ts');
	const { state } = await import(entry);

	state.tables = [PRODUCT_TABLE, SHOP_TABLE];
	const project = { root, application: entry };

	const capture = captureConsole();

	const warnings: string[] = [];

	const originalWarn = console.warn;

	console.warn = (message: string) => warnings.push(message);
	const previous = process.exitCode;

	return {
		root,
		project,
		state,
		warnings,
		logs: capture.logs,
		text: () => capture.logs.splice(0).join('\n'),
		run: (name: string, args: string[] = []) => runInEnvironment(project, name, args, {}),
		product: () => readFile(join(root, 'src/models/Product.ts'), 'utf8'),
		async [Symbol.asyncDispose]() {
			capture.restore();
			console.warn = originalWarn;
			process.exitCode = previous ?? 0;
			await rm(root, { force: true, recursive: true });
		},
	};
}

/** The lines a preview marks as added or removed. */
const changedLines = (preview: string) => preview.split('\n').filter((line) => /^[+-] /.test(line));

test('model:check names the file, model and field of every difference and exits 1', async () => {
	await using app = await application();

	await app.run('model:check');
	expect(process.exitCode).toBe(1);
	expect(app.text().split('\n')).toEqual([
		'Product (src/models/Product.ts): field price is field.number() but the column is numeric (field.string())',
		'Product (src/models/Product.ts): field gone has no column in products',
		'Product (src/models/Product.ts): column added is not in the model',
		'Run bun strata model:sync Product to update its fields.',
	]);
	// The catalog is read without migrating.
	expect(app.state.boots).toEqual([expect.objectContaining({ mode: 'command', migrate: false })]);

	await app.run('model:check', ['Shop']);
	expect(app.text()).toBe('1 model(s) match their tables.');
	await expect(app.run('model:check', ['Ghost'])).rejects.toThrow('Registered: Product, Shop.');
});

test('model:check leaves the workspace column of a workspace table to the database', async () => {
	await using app = await application();

	const columns = [...(SHOP_TABLE.columns ?? []), column('workspace_id', 'integer')];

	app.state.tables = [PRODUCT_TABLE, { ...SHOP_TABLE, columns, rls: true, forced_rls: true }];
	await app.run('model:check', ['Shop']);
	expect(app.text()).toBe('1 model(s) match their tables.');

	// Without row-level security it is a column like any other.
	app.state.tables = [PRODUCT_TABLE, { ...SHOP_TABLE, columns }];
	await app.run('model:check', ['Shop']);
	expect(app.text()).toContain('column workspace_id is not in the model');
});

test('model:check reports a table the runtime role cannot read, or that is absent', async () => {
	await using app = await application();

	app.state.tables = [{ ...PRODUCT_TABLE, readable: false }];
	process.exitCode = 0;
	await app.run('model:check', ['--json']);
	expect(process.exitCode).toBe(1);
	expect(JSON.parse(app.text())).toEqual({
		ok: false,
		models: 2,
		findings: [
			{
				model: 'Product',
				table: 'products',
				problem: 'unreadable-table',
				message: 'the runtime role cannot read table products',
				file: 'src/models/Product.ts',
			},
			{
				model: 'Shop',
				table: 'shops',
				problem: 'missing-table',
				message: 'table shops does not exist',
				file: 'src/models/Shop.ts',
			},
		],
	});
	await app.run('model:sync', ['Shop']);
	expect(app.text()).toBe(
		'Shop: not rewritten, table shops does not exist. Change it by hand:\n  table shops does not exist',
	);
	await app.run('model:check');
	expect(app.text()).not.toContain('model:sync');
});

test('model:sync rewrites the fields block alone, and --dry-run writes nothing', async () => {
	await using app = await application();

	await app.run('model:sync', ['Product', '--dry-run']);
	const preview = app.text();

	expect(changedLines(preview)).toEqual([
		'-     price: field.number(),',
		'+     price: field.string(),',
		'-     gone: field.nullable(field.string()),',
		'+     added: field.nullable(field.timestamp()),',
	]);
	expect(await app.product()).toBe(PRODUCT);

	await app.run('model:sync', ['Product']);
	expect(app.text()).toBe(
		[
			'Product: updated the fields in src/models/Product.ts.',
			'  Added added. static $fillable is unchanged.',
			'  Removed gone.',
			'  To expose added, add these lines yourself:',
			'  src/models/Product.ts, in static $fillable:',
			'    "added",',
			'  Then run: bun fmt src/models/Product.ts',
		].join('\n'),
	);
	expect(await app.product()).toBe(
		PRODUCT.replace('price: field.number(),', 'price: field.string(),').replace(
			'    gone: field.nullable(field.string()),\n',
			'    added: field.nullable(field.timestamp()),\n',
		),
	);
});

test('--dry-run marks the one line a new column adds', async () => {
	await using app = await application();

	app.state.tables = [
		PRODUCT_TABLE,
		{ ...SHOP_TABLE, columns: [...SHOP_TABLE.columns, column('city', 'text', true)] },
	];
	await writeFile(
		join(app.root, 'src/models/Shop.ts'),
		SHOP.replace(
			'fields: { id: field.number(), name: field.string() },',
			'fields: {\n    id: field.number(),\n    name: field.string(),\n  },',
		),
	);
	await app.run('model:sync', ['Shop', '--dry-run']);
	expect(changedLines(app.text())).toEqual(['+     city: field.nullable(field.string()),']);
});

test.each([
	['over users without updateProfile', 'users', ''],
	['with an updateProfile of its own', 'members', 'static updateProfile() {}'],
])('a model %s is exposed like any other', async (_, name, body) => {
	await using app = await application(
		'',
		`export class Comment extends defineModel({
  table: "${name}",
  fields: { id: field.number() },
}) { ${body} }`,
	);

	app.state.tables = [table(name, [column('id', 'integer'), column('bio', 'text', true)])];
	await app.run('model:sync', ['Comment', '--dry-run']);
	const preview = app.text();

	expect(preview).toContain('To expose bio, add these lines yourself:');
	expect(preview).not.toContain('Change bio with');
});

test('model:sync writes the model the way the formatter leaves it', async () => {
	await using app = await application();

	const long = 'a_column_name_as_long_as_postgresql_allows_it_to_be_for_a_field';

	app.state.tables = [
		{ ...PRODUCT_TABLE, columns: [...PRODUCT_TABLE.columns, column(long, 'text', true)] },
		SHOP_TABLE,
	];
	const original = await app.product();

	await app.run('model:sync', ['Product', '--dry-run']);

	const preview = app.text();

	await app.run('model:sync', ['Product']);

	const written = await app.product();

	// The long name wraps, and the preview marks the lines the run goes on to write, no others.
	const lines = (source: string) => source.split('\n');

	const added = lines(written).filter((line) => !lines(original).includes(line));

	const removed = lines(original).filter((line) => !lines(written).includes(line));

	expect(added.length).toBeGreaterThan(3);
	expect(changedLines(preview).sort()).toEqual(
		[...added.map((line) => `+ ${line}`), ...removed.map((line) => `- ${line}`)].sort(),
	);

	const formatted = Bun.spawnSync([process.execPath, 'fmt', '--stdin-filepath=Product.ts'], {
		cwd: app.root,
		stdin: Buffer.from(written),
	});

	expect(written).toContain(long);
	expect(written).toBe(formatted.stdout.toString());
});

test('model:sync refuses what it cannot rewrite safely and leaves the file alone', async () => {
	await using app = await application();

	const file = join(app.root, 'src/models/Product.ts');

	const spread = PRODUCT.replace('    id: field.number(),', '    ...shared,');

	await writeFile(file, spread);
	process.exitCode = 0;
	await app.run('model:sync', ['Product']);
	expect(process.exitCode).toBe(1);
	expect(app.text()).toContain(
		'Product: not rewritten, the entry "...shared" is not a plain name: field.kind() declaration. Change it by hand:\n  field price is',
	);
	expect(await app.product()).toBe(spread);

	// A removed column a declaration still names would stop the application booting.
	app.state.tables = [
		table(
			'products',
			PRODUCT_TABLE.columns.filter((item) => item.name !== 'shop_id'),
		),
		SHOP_TABLE,
	];
	await app.run('model:sync', ['Product']);
	expect(app.text()).toContain('not rewritten, remove shop_id from $fillable first.');
	expect(await app.product()).toBe(spread);
});

test('model:sync has nothing to do for matching models and cannot rewrite table metadata', async () => {
	await using app = await application(
		'class Legacy extends defineModel({ table: "legacy", fields: { id: field.number() } }) {}\nexport const models = [Shop, Legacy];',
	);

	await app.run('model:sync', ['Shop']);
	expect(app.text()).toBe('Nothing to sync: the models match their tables.');

	app.state.tables = [table('legacy', [column('id', 'integer'), column('extra', 'text')])];
	await app.run('model:sync', ['Legacy']);
	expect(app.text()).toContain('it is not a class model declared with defineModel');
});

test('model:show tells the fields, relations, workspace column and bookkeeping of a model', async () => {
	await using app = await application(
		'class Legacy extends defineModel({ table: "legacy", fields: { id: field.number(), workspace_id: field.number() } }) {}\nexport const models = [Product, Shop, Legacy];',
	);

	await app.run('model:show', ['Product', '--json']);
	expect(JSON.parse(app.text())).toEqual({
		name: 'Product',
		table: 'products',
		primaryKey: 'id',
		fields: [
			{ name: 'id', type: 'number', nullable: false },
			{ name: 'price', type: 'number', nullable: false },
			{ name: 'shop_id', type: 'number', nullable: false },
			{ name: 'settings', type: 'string', nullable: false, cast: 'json' },
			{ name: 'gone', type: 'string', nullable: true },
		],
		fillable: ['price', 'shop_id'],
		hidden: ['price'],
		relations: [
			{
				name: 'shop',
				kind: 'belongsTo',
				model: 'Shop',
				table: 'shops',
				foreignKey: 'shop_id',
				ownerKey: 'id',
			},
		],
		workspace: null,
		softDeletes: 'deleted_at',
		timestamps: true,
	});

	await app.run('model:show', ['Product']);
	const table = app.text();

	expect(table).toContain('model         Product\n  table         products');
	expect(table).toContain('workspace     no');
	expect(table).toContain('field     type    nullable  cast\n  id        number  no        -');
	expect(table).toMatch(/shop\s+belongsTo\s+Shop\s+shops\s+foreignKey=shop_id ownerKey=id/);

	await app.run('model:show', ['Legacy', '--json']);
	expect(JSON.parse(app.text())).toMatchObject({
		table: 'legacy',
		fields: [{ name: 'id' }, { name: 'workspace_id' }],
		relations: [],
		workspace: 'workspace_id',
		softDeletes: false,
	});
	await expect(app.run('model:show')).rejects.toThrow('requires <Model>');
	await expect(app.run('model:show', ['Ghost'])).rejects.toThrow('No registered model');
});

test('after a development migration each drifted model gets one line, and only there', async () => {
	await using app = await application();

	for (const environment of [
		{},
		{ APP_ENV: 'production' },
		{ APP_ENV: 'staging' },
		{ APP_ENV: 'test' },
		{ APP_ENV: 'development', NODE_ENV: 'production' },
	]) {
		await reportModelDrift(app.project, environment);
	}

	expect(app.state.reads).toEqual([]);
	await reportModelDrift(app.project, { APP_ENV: 'local' });
	expect(app.logs).toEqual([
		'Product: field price is field.number() but the column is numeric (field.string()), field gone has no column in products, column added is not in the model; run bun strata model:sync Product',
	]);
	expect(app.state.reads[0]).toEqual({ APP_ENV: 'local' });
	// Reporting boots nothing, so no provider of the application runs.
	expect(app.state.boots).toEqual([]);
});

test('a comparison that fails at any step says why and leaves the migration successful', async () => {
	await using app = await application();

	for (const [step, reason] of [
		['boot', 'modules did not load'],
		['catalog', 'Cannot connect to PostgreSQL.'],
		['comparison', 'a model \\u001b[2J broke'],
	] as const) {
		app.state.fail = step;
		app.warnings.length = 0;
		process.exitCode = 0;
		await reportModelDrift(app.project, { APP_ENV: 'development' });
		expect(process.exitCode).toBe(0);
		expect(app.warnings).toHaveLength(1);
		expect(app.warnings[0]).toStartWith(`Models were not compared with the database: ${reason}`);
		expect(app.warnings[0]).toEndWith('\nRun bun strata model:check.');
		expect(app.warnings[0]).not.toContain('TypeError');
		expect(app.warnings[0]).not.toContain('second line');
	}

	expect(app.logs).toEqual([]);
});

test('a diagnosed failure of the comparison cannot drive the terminal either', async () => {
	await using app = await application();

	app.state.fail = 'diagnosed';
	await reportModelDrift(app.project, { APP_ENV: 'local' });
	expect(app.warnings[0]).toContain('relation "a\\u001b[2J\\u202e" does not exist');
	expect(app.warnings[0]).not.toContain('\u001b');
	expect(app.warnings[0]).not.toContain('\u202e');
});

test('--from-table takes its model name alone and refuses what is not a model', async () => {
	await using app = await application();

	const previous = process.cwd();

	try {
		process.chdir(app.root);
		await writeFakeApplication(process.cwd(), 'src/app.ts');
		for (const extra of [['--fields=name:string'], ['-m']]) {
			await expect(makeModelCommand('Record', '--from-table', 'records', ...extra)).rejects.toThrow(
				'takes the model name only',
			);
		}

		await expect(makeModelCommand('Record', '--from-table', "records' OR 1")).rejects.toThrow(
			'simple identifier',
		);
		app.state.tables = [];
		await expect(makeModelCommand('Record', '--from-table', 'records')).rejects.toThrow(
			'does not exist',
		);
		app.state.tables = [{ ...table('records', []), readable: false }];
		await expect(makeModelCommand('Record', '--from-table=records')).rejects.toThrow(
			'cannot read table records',
		);
		app.state.tables = [{ ...table('records', []), primary_key: ['a', 'b'] }];
		await expect(makeModelCommand('Record', '--from-table=records')).rejects.toThrow(
			'single-column primary key',
		);
		app.state.tables = [table('records', [column('id', 'point')])];
		await expect(makeModelCommand('Record', '--from-table=records')).rejects.toThrow(
			'primary key id of records has a type',
		);

		app.state.tables = [
			table('records', [
				column('id', 'integer'),
				column('mood', 'mood', true, true),
				// The signed-in request names the account: no client sets it.
				column('user_id', 'integer', false, false, { references: 'users' }),
				column('odd\nname', 'point'),
				column('__proto__', 'text'),
				column('Weird Name', 'text'),
				column('created_at', 'timestamp with time zone'),
				column('updated_at', 'timestamp with time zone'),
			]),
		];
		app.logs.length = 0;
		await makeModelCommand('Shop/Record', '--from-table=records');
		const source = await readFile('src/models/Shop/Record.ts', 'utf8');

		expect(source).toContain('mood: field.nullable(field.string()),');
		// A column name cannot end the comment that reports it.
		expect(source).toContain('// column "odd\\nname" (point) has no model field for its name');
		expect(source).toContain('// column "__proto__" (text) has no model field for its name');
		expect(source).toContain('// column "Weird Name" (text) has no model field for its name');
		expect(source).toContain('static $timestamps = true;');
		expect(app.logs.join('\n')).toContain('Add the columns clients may set: mood.');
	} finally {
		process.chdir(previous);
	}
});

test('model:show names no related model for a morphTo relation', async () => {
	await using app = await application(
		undefined,
		`export class Comment extends defineModel({
  table: "comments",
  fields: { id: field.number(), target_type: field.string(), target_id: field.number() },
}) {
  target() {
    return this.morphTo({ shop: Shop }, "target");
  }
}
`,
	);

	await app.run('model:show', ['Comment', '--json']);
	const [relation] = JSON.parse(app.text()).relations;

	expect(relation).toMatchObject({ name: 'target', kind: 'morphTo' });
	expect(relation).not.toHaveProperty('table');
});

test('catalog text cannot leave the comment that reports it', async () => {
	await using app = await application();

	const previous = process.cwd();

	// Every one of these ends a line comment or reorders how the line reads.
	const hostile = [
		'\u2028',
		'\u2029',
		'\r',
		'\n',
		'\u0085',
		'\v',
		'\f',
		'\u202e',
		'\u2066',
		'\u200f',
	];

	app.state.tables = [
		table('records', [
			column('id', 'integer'),
			...hostile.map((unit, index) =>
				column(`a${index}${unit}},softDeletes:console.log('PWNED'),x:{//`, 'text'),
			),
			column('b', `point${hostile.join('')}`),
		]),
	];
	try {
		process.chdir(app.root);
		await writeFakeApplication(process.cwd(), 'src/app.ts');
		await makeModelCommand('Record', '--from-table', 'records');
	} finally {
		process.chdir(previous);
	}

	const source = await readFile(join(app.root, 'src/models/Record.ts'), 'utf8');

	expect(source.replaceAll('\n', '')).toMatch(/^[\x20-\x7e]*$/);
	expect(source).toContain('a0\\u2028},softDeletes');
	// Nothing but comments mentions the payload.
	const code = new Bun.Transpiler({ loader: 'ts' }).transformSync(source);

	expect(code).not.toContain('PWNED');
});

test('model:sync replaces the file in one step', async () => {
	await using app = await application();

	const path = join(app.root, 'src/models/Product.ts');

	await chmod(path, 0o640);
	const before = await stat(path);

	await app.run('model:sync', ['Product']);

	// A new file took the old one's place, with its mode; nothing temporary remains.
	const after = await stat(path);

	expect(after.ino).not.toBe(before.ino);
	expect(after.mode).toBe(before.mode);
	expect((await readdir(join(app.root, 'src/models'))).sort()).toEqual(['Product.ts', 'Shop.ts']);
	expect(await app.product()).toContain('added: field.nullable(field.timestamp()),');
});

test('model:sync prints the lines that expose a column and where a removed one is named', async () => {
	await using app = await application();

	const put = async (file: string, content = '') => {
		await mkdir(dirname(join(app.root, file)), { recursive: true });
		await writeFile(join(app.root, file), content);
	};

	for (const file of [
		'src/http/requests/StoreProductRequest.ts',
		'src/http/requests/UpdateProductRequest.ts',
		'src/db/factories/ProductFactory.ts',
		'src/db/seeders/ProductSeeder.ts',
		'tests/feature/ProductResource.test.ts',
	]) {
		await put(file);
	}

	await put('src/http/resources/ProductResource.ts', 'const shown = (record) => record.gone;\n');
	// Not this model's column, and the history of this one.
	await put('src/other.ts', 'export const gone = 1;\n');
	await put('src/db/migrations/1_products.ts', 'table.string("gone"); // Product\n');

	await app.run('model:sync', ['Product', '--dry-run']);
	const output = app.text();

	const stamp = 'added: [rule.nullable(), rule.timestamp()],';

	for (const line of [
		'src/http/requests/StoreProductRequest.ts, in the rules (import rule from "@getstrata/framework/validation"):\n    ' +
			stamp,
		'src/http/requests/UpdateProductRequest.ts, in the rules (import rule from "@getstrata/framework/validation"):\n    added: [rule.sometimes(), rule.nullable(), rule.timestamp()],',
		'src/http/resources/ProductResource.ts, in the resource (import serializeDate from "@getstrata/framework/http"):\n    added: { schema: ',
		'  These write rows and may need the new columns too: src/db/factories/ProductFactory.ts, src/db/seeders/ProductSeeder.ts, tests/feature/ProductResource.test.ts',
		'  gone is still named here:\n    src/http/resources/ProductResource.ts:1: const shown = (record) => record.gone;',
	]) {
		expect(output).toContain(line);
	}

	expect(output).not.toContain('src/other.ts');
	expect(output).not.toContain('migrations/1_products.ts');
	expect(await app.product()).toBe(PRODUCT);
});

test('model:sync names the comment it leaves above a removed field', async () => {
	await using app = await application();

	const file = join(app.root, 'src/models/Product.ts');

	await writeFile(file, PRODUCT.replace('    gone:', '    // Old imports.\n    gone:'));
	await app.run('model:sync', ['Product']);

	expect(app.text()).toContain('Left in place above the removed field gone: // Old imports.');
});

/** A model written by hand, under a name no other case of this file imports. */
async function writeModel(name: string, fields: string, body = '', table = 'records') {
	await writeFile(
		`src/models/${name}.ts`,
		`import { defineModel, encrypted, field } from "@getstrata/framework/model";

export class ${name} extends defineModel({
  table: "${table}",
  fields: { id: field.number(), ${fields} },
}) {
  ${body}
}
`,
	);
}

/** The application of `app`, as the working directory of a make command. */
async function inside(root: string, work: () => Promise<void>) {
	const previous = process.cwd();

	try {
		process.chdir(root);
		await writeFakeApplication(process.cwd(), 'src/app.ts');
		await writeFile(
			'src/models/User.ts',
			'import { defineAccountModel } from "@getstrata/framework/model";\n\nexport class User extends defineAccountModel() {}\n',
		);
		await work();
	} finally {
		process.chdir(previous);
	}
}

const read = (name: string, rls = false) =>
	existingModel(name, ['src', 'models', `${name}.ts`], { workspaces: rls, environment: {} });

test('the fields of a model that exists are what it declares and what its table allows', async () => {
	await using app = await application();

	app.state.tables = [
		table('records', [
			column('id', 'integer'),
			column('title', 'text'),
			column('seen', 'integer', false, false, { hasDefault: true }),
			column('total', 'integer', false, false, { generated: true }),
			column('secret', 'text', true),
			column('secret_lookup', 'text', true),
			column('token', 'text', true),
			column('at', 'timestamp with time zone', true),
			column('shop_id', 'integer', false, false, { references: 'shops' }),
			column('user_id', 'integer', false, false, { references: 'users' }),
			column('created_at', 'timestamp with time zone'),
		]),
		SHOP_TABLE,
	];

	await inside(app.root, async () => {
		await writeModel(
			'Entry',
			`title: field.string(), seen: field.number(), total: field.number(),
    secret: encrypted({ lookup: "secret_lookup" }).nullable(), token: field.nullable(field.string()),
    at: field.nullable(field.string()), shop_id: field.number(), user_id: field.number(),
    created_at: field.timestamp()`,
			`static $fillable = ["title", "secret", "shop_id", "token"] as const;
  static $visible = ["id", "title", "seen", "total", "secret", "at", "shop_id", "user_id"] as const;
  static $casts = { at: "datetime" } as const;`,
		);
		const model = await read('Entry');

		const summary = Object.fromEntries(
			model.fields.map((spec) => [
				spec.name,
				[spec.type, spec.readOnly ?? false, spec.hidden ?? false, spec.relation?.related.className],
			]),
		);

		expect(summary).toEqual({
			title: ['text', false, false, undefined],
			seen: ['integer', true, false, undefined],
			total: ['integer', true, false, undefined],
			secret: ['encrypted', false, false, undefined],
			token: ['text', true, true, undefined],
			// Declared as text over a timestamp column: a request sends it as it is written.
			at: ['text', true, false, undefined],
			shop_id: ['integer', false, false, 'Shop'],
			user_id: ['integer', false, false, 'User'],
		});
		expect(model.bookkeeping).toEqual(['created_at']);
		expect(model.unwritten).toEqual(['total']);
		expect(model.softDeletes).toBe(false);
	});
});

test('a model that exists is refused where a resource of it could not be written safely', async () => {
	await using app = await application();

	const id = column('id', 'integer');

	await inside(app.root, async () => {
		const refused = async (
			name: string,
			fields: string,
			columns: ReturnType<typeof column>[],
			message: string,
			{ body = 'static $fillable = ["title"] as const;', rls = false, name: own = 'records' } = {},
		) => {
			app.state.tables = [table(own, columns), SHOP_TABLE];
			await writeModel(name, fields, body, own);
			await expect(read(name, rls)).rejects.toThrow(message);
		};

		const title = column('title', 'text');

		const titled = 'title: field.string()';

		await writeFile('src/models/Nothing.ts', 'export const other = 1;\n');
		await expect(read('Nothing')).rejects.toThrow('must export a model class named Nothing');
		await refused('Account', titled, [id, title], 'is the account model', { name: 'users' });
		await writeFile(
			'src/models/Keyless.ts',
			(await Bun.file('src/models/Account.ts').text())
				.replace('class Account', 'class Keyless')
				.replace('"users",', '"keyless",\n  primaryKey: "title",'),
		);
		await expect(read('Keyless')).rejects.toThrow('numeric key named id');
		await refused('Shared', titled, [id, title], 'is not workspace-isolated', { rls: true });
		await refused('Drifted', titled, [id], 'disagree');
		await refused(
			'Placed',
			titled,
			[id, column('title', 'point')],
			'cannot validate title (point)',
		);
		await refused(
			'Locked',
			`${titled}, code: field.string()`,
			[id, title, column('code', 'text')],
			'code is required, but no request sets it',
		);
		// A column PostgreSQL computes does not hide the one after it.
		await refused(
			'Coded',
			`${titled}, slug: field.string(), code: field.string()`,
			[
				id,
				title,
				column('slug', 'text', false, false, { generated: true }),
				column('code', 'text'),
			],
			'code is required, but no request sets it',
		);
		await refused(
			'Veiled',
			`${titled}, code: field.string()`,
			[id, title, column('code', 'text')],
			'static $hidden of Veiled keeps it out of requests',
			{
				body: 'static $fillable = ["title", "code"] as const; static $hidden = ["code"] as const;',
			},
		);
		await refused(
			'Sealed',
			'title: field.nullable(field.string())',
			[id, column('title', 'text', true)],
			'needs a column a request may set',
			{ body: '' },
		);
		await refused(
			'Orphaned',
			`${titled}, thing_id: field.number()`,
			[id, title, column('thing_id', 'integer', false, false, { references: 'things' })],
			'which no model declares',
			{ body: 'static $guarded = ["id"] as const;' },
		);
		await refused(
			'Misnamed',
			`${titled}, store: field.number()`,
			[id, title, column('store', 'integer', false, false, { references: 'shops' })],
			'from a column named <relation>_id',
			{ body: 'static $guarded = ["id"] as const;' },
		);
	});
});

test('make:resource reads a model that exists and writes neither it nor a migration', async () => {
	await using app = await application();

	app.state.tables = [
		table('records', [
			column('id', 'integer'),
			column('title', 'text'),
			column('created_at', 'timestamp with time zone'),
			column('deleted_at', 'timestamp with time zone', true),
		]),
		table('stores', [column('id', 'integer'), column('name', 'text')]),
	];

	await inside(app.root, async () => {
		await mkdir('src/routes', { recursive: true });
		await writeFile(
			'src/routes/api.ts',
			'import { defineRoutes } from "@getstrata/framework/routes";\n\nexport default defineRoutes({});\n',
		);
		await writeModel(
			'Record',
			'title: field.string(), created_at: field.timestamp(), deleted_at: field.nullable(field.timestamp())',
			'static $fillable = ["title"] as const;',
		);
		await writeModel(
			'Store',
			'name: field.string()',
			'static $fillable = ["name"] as const;',
			'stores',
		);
		await mkdir('src/policies', { recursive: true });
		await writeFile('src/policies/StorePolicy.ts', '');
		const before = await readFile('src/models/Record.ts', 'utf8');

		await expect(makeResourceCommand('Record', '--crud', '--fields=title:string')).rejects.toThrow(
			'--fields is for a new model',
		);
		await expect(makeResourceCommand('Record', '--crud', '--parent=Store')).rejects.toThrow(
			'has no column store_id',
		);
		await makeResourceCommand('Record', '--crud');

		expect(await readFile('src/models/Record.ts', 'utf8')).toBe(before);
		expect(await Bun.file('src/db/migrations').exists()).toBe(false);
		const factory = await readFile('src/db/factories/RecordFactory.ts', 'utf8');

		expect(factory).toContain('created_at: new Date()');
		expect(factory).toContain('deleted_at: null');
	});
});
