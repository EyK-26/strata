import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
	availablePort,
	createChildSupervisor,
	throwFailures,
} from '../tests/helpers/childSupervisor';
import { encryptionKeyring } from '../tests/helpers/encryptionKeyring';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';
import { withIsolatedPostgres } from '../tests/helpers/isolatedPostgres';

import { applicationSpecifier } from './generated-app.ts';

const databases = ['postgres'] as const;

const passed: string[] = [];

for (const database of databases) {
	const fixture = await createGeneratedSecurityApp(false, [
		'--frontend=react',
		'--cache=array',
		'--queue=sync',
		'--mail=log',
	]);

	const env: Record<string, string | undefined> = {
		...Object.fromEntries(
			Object.entries(process.env).filter(([key]) =>
				['PATH', 'HOME', 'TMPDIR', 'USER', 'SHELL'].includes(key),
			),
		),
		APP_ENV: 'local',
		DATABASE_URL: fixture.runtimeUrl,
		APP_DATABASE_URL: fixture.runtimeUrl,
		MIGRATION_DATABASE_URL: '',
		SESSION_SECRET: crypto.randomUUID() + crypto.randomUUID(),
		// Administrators have a second factor, whose secret is encrypted.
		KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		MAIL_DRIVER: 'log',
		APP_URL: 'http://localhost:3000',
		CSRF_TARGET_ORIGIN: undefined,
	};

	const failures: unknown[] = [];

	const supervisor = createChildSupervisor({
		interruption: 'Generated model verification interrupted by SIGTERM.',
		failures,
		killAfterMs: 5000,
	});

	async function run(
		args: string[],
		expected = 0,
		migration = false,
		extra: Record<string, string> = {},
	): Promise<string> {
		const { output } = await supervisor.run([process.execPath, ...args], {
			cwd: fixture.app,
			env: { ...env, MIGRATION_DATABASE_URL: migration ? fixture.migrationUrl : '', ...extra },
			expectCode: expected,
			exitMessage: (text) => `${database}: ${args.join(' ')}\n${text}`,
			failure: 'Generated model child exit/output collection failed.',
		});

		return output;
	}

	const cli = join(fixture.app, 'node_modules/.bin/strata');

	try {
		assert.match(await run([cli, 'help']), /make:model/);
		const migrations = join(fixture.app, 'src/db/migrations');

		const initialMigrations = await readdir(migrations);

		await run([cli, 'make:model', 'Native/Lead', '--table=native_records', '--key-type=string']);
		await run([cli, 'make:factory', 'Native/Lead']);
		await run([cli, 'make:model', 'Counter']);
		assert.deepEqual(await readdir(migrations), initialMigrations);
		const model = join(fixture.app, 'src/models/Native/Lead.ts');

		const digest = createHash('sha256')
			.update(await readFile(model))
			.digest('hex');

		assert.match(await run([cli, 'make:model', 'Native/Lead'], 1), /already exists/);
		assert.equal(
			createHash('sha256')
				.update(await readFile(model))
				.digest('hex'),
			digest,
		);
		assert.match(await run([cli, 'make:model', '../Escape'], 1), /relative name/);
		assert.match(
			await run([cli, 'make:model', 'Other', '--migrations'], 1),
			/^Unknown option for make:model: --migrations\./,
		);
		assert.equal(await Bun.file(join(fixture.app, 'src/models/Other.ts')).exists(), false);
		assert.match(await run([cli, 'make:model', '--help']), /--primary-key/);
		// Deliberate application-owned domain edits after generation; no schema inference.
		await run([cli, 'make:model', 'Contact', '--table=workflow_contacts', '--key-type=string']);
		const contactPath = join(fixture.app, 'src/models/Contact.ts');

		const contact = await readFile(contactPath, 'utf8');

		let editedContact = contact;

		for (const [before, after] of [
			['id: field.string(),', 'id: field.string(),\n    name: field.string(),'],
			['static $fillable = ["id"]', 'static $fillable = ["id", "name"]'],
		]) {
			assert.ok(before !== undefined && after !== undefined);
			assert.equal(
				editedContact.split(before).length,
				2,
				`Canonical Contact edit must match exactly once: ${before}`,
			);
			editedContact = editedContact.replace(before, after);
		}

		await writeFile(contactPath, editedContact);
		// Factories consume the edited model record.
		await run([cli, 'make:factory', 'Contact']);
		const contactFactory = await readFile(
			join(fixture.app, 'src/db/factories/ContactFactory.ts'),
			'utf8',
		);

		assert.match(contactFactory, /models\/Contact\.ts/);
		await run([cli, 'make:model', 'Product']);
		await run([cli, 'make:factory', 'Product']);
		const productFactoryPath = join(fixture.app, 'src/db/factories/ProductFactory.ts');

		const productFactory = await readFile(productFactoryPath, 'utf8');

		assert.match(productFactory, /models\/Product\.ts/);
		await run([cli, 'make:module', 'Gadget']);
		assert.equal(
			await readFile(productFactoryPath, 'utf8'),
			productFactory,
			'Module generation preserves the factory made first.',
		);
		assert.ok(await Bun.file(join(fixture.app, 'src/modules/gadget/index.ts')).exists());
		const filesBeforeHelp = (await readdir(join(fixture.app, 'src'), { recursive: true })).sort();

		for (const command of ['make:factory', 'make:module']) {
			assert.match(await run([cli, command, 'Unused', '--help']), /Usage:/);
			assert.match(await run([cli, command, '../Escape'], 1), /valid relative name/);
		}

		assert.deepEqual(
			(await readdir(join(fixture.app, 'src'), { recursive: true })).sort(),
			filesBeforeHelp,
			'Help and invalid names create no scaffold files.',
		);
		assert.deepEqual(
			await readdir(migrations),
			initialMigrations,
			'The model, factory and module generators write no migration.',
		);
		// Two related namespaced models.
		for (const model of ['Shop/Category', 'Shop/Product']) {
			await run([cli, 'make:model', model, '-mfs']);
		}

		const shop = join(fixture.app, 'src/models/Shop');

		const product = join(shop, 'Product.ts');

		const productMigration = (await readdir(migrations)).find((name) =>
			name.endsWith('_create_shop_products.ts'),
		);

		assert.ok(productMigration);
		const schema = join(migrations, productMigration);

		const addCategory = (await readFile(schema, 'utf8')).replace(
			'table.timestamps();',
			`table.foreignId("category_id").nullable().constrained("shop_categories");
      table.timestamps();`,
		);

		assert.match(addCategory, /constrained\("shop_categories"\)/);
		await writeFile(schema, addCategory);
		const factory = join(fixture.app, 'src/db/factories/Shop/ProductFactory.ts');

		await writeFile(
			factory,
			(await readFile(factory, 'utf8')).replace(
				/name: (["'])ShopProduct example/,
				'category_id: null, name: $1ShopProduct example',
			),
		);

		const declaration = (await readFile(product, 'utf8'))
			.replace('fields: {', 'fields: { category_id: field.number().nullable(),')
			.replace(/static \$fillable = \[/, 'static $fillable = ["category_id", ')
			.replace(
				'static $timestamps = true;',
				`static $timestamps = true;
  category() { return this.belongsTo(ShopCategory, "category_id"); }`,
			);

		assert.match(declaration, /this\.belongsTo/);
		await writeFile(product, `import { ShopCategory } from "./Category.ts";\n${declaration}`);
		await run([cli, 'make:model', 'StockItem', '-mfs', '--key-type=string', '--primary-key=sku']);
		assert.ok((await readdir(migrations)).some((name) => name.endsWith('_create_stock_items.ts')));
		const apiRegistry = join(fixture.app, 'src/routes/api.ts');

		const apiBefore = await readFile(apiRegistry, 'utf8');

		assert.match(await run([cli, 'make:resource', '--help']), /--crud/);
		assert.match(
			await run([cli, 'make:resource', 'Shop/Widget', '--crud']),
			/Added \/shop-widgets to src\/routes\/api\.ts/,
		);
		const apiAfter = await readFile(apiRegistry, 'utf8');

		assert.equal(apiAfter.split('resource("/shop-widgets"').length, 2);
		assert.notEqual(apiAfter, apiBefore);
		// The edited routes file is still what the application's formatter writes.
		await run(['fmt', '--check', 'src/routes/api.ts']);
		// The generated HTTP test runs as written, against its own disposable database.
		await withIsolatedPostgres(async (database) => {
			const onTestDatabase = (url: string) => {
				const target = new URL(url);

				target.pathname = `/${database.name}`;

				return target.href;
			};

			const testEnv = {
				TEST_DATABASE_URL: onTestDatabase(fixture.runtimeUrl),
				TEST_MIGRATION_DATABASE_URL: onTestDatabase(fixture.migrationUrl),
			};

			await run([cli, 'migrate', '--test'], 0, false, testEnv);
			assert.match(
				await run([cli, 'test', 'tests/feature/Shop/WidgetResource.test.ts'], 0, false, testEnv),
				/ 0 fail/,
			);
		}, 'model_resource');
		await run([cli, 'make:view', 'contacts/show']);
		await run([cli, 'make:migration', 'create_native_records']);
		const beforeDuplicate = (await readdir(join(fixture.app, 'src'), { recursive: true })).sort();

		assert.match(
			await run([cli, 'make:model', 'Duplicate', '--table=native_records', '-mfs'], 1),
			/create_native_records\.ts/,
		);
		assert.match(
			await run([cli, 'make:migration', 'create_shop_products'], 1),
			/create_shop_products\.ts/,
		);
		assert.deepEqual(
			(await readdir(join(fixture.app, 'src'), { recursive: true })).sort(),
			beforeDuplicate,
			'Conflicting migrations must leave no model or companion files.',
		);
		const migrationName = (await readdir(migrations)).find((name) =>
			name.endsWith('_create_native_records.ts'),
		);

		assert.ok(migrationName);
		await writeFile(
			join(migrations, migrationName),
			`import { defineMigration } from "@getstrata/framework/database";
export default defineMigration({
  name: "${migrationName.slice(0, -3)}",
  up(schema) {
    schema.create("native_records", (table) => { table.uuid("id").primary(); });
    schema.create("counters", (table) => { table.id(); });
    schema.create("workflow_contacts", (table) => { table.uuid("id").primary(); table.string("name"); });
  },
  down(schema) {
    schema.drop("workflow_contacts"); schema.drop("counters"); schema.drop("native_records");
  },
});
`,
		);
		await run([cli, 'migrate'], 0, true);
		const inventory = JSON.parse(await run([cli, 'route:list', '--path=shop-widgets', '--json']));

		assert.ok(
			inventory.some(
				({ path, method }: { path: string; method: string }) =>
					path === '/api/v1/shop-widgets' && method === 'POST',
			),
		);
		assert.match(await run([cli, 'policy:list']), /shop-widgets/);
		assert.match(await run([cli, 'model:show', 'ShopWidget']), /shop_widgets/);
		assert.match(await run([cli, 'db:show']), /shop_widgets/);
		assert.match(await run([cli, 'db:table', 'shop_widgets']), /shop_widgets_pkey/);
		assert.match(await run([cli, 'queue:monitor']), /unfinished/);
		assert.match(await run([cli, 'doctor', '--json']), /"ready": true/);

		await writeFile(
			join(fixture.app, 'model-contract.ts'),
			`import assert from 'node:assert/strict';
import {PersistenceError} from '@getstrata/framework/errors';
import { DB, defineTable } from '@getstrata/framework/database';
import {bootApplication} from '@getstrata/framework/application';import definition from '${applicationSpecifier()}';
import {NativeLead} from './src/models/Native/Lead.ts';
import {createNativeLeadFactory} from './src/db/factories/Native/LeadFactory.ts';
import {Counter} from './src/models/Counter.ts';
import {StockItem} from './src/models/StockItem.ts';
import {createStockItemFactory} from './src/db/factories/StockItemFactory.ts';
import StockItemSeeder from './src/db/seeders/StockItemSeeder.ts';
import {ShopCategory} from './src/models/Shop/Category.ts';
import {ShopProduct} from './src/models/Shop/Product.ts';
import CategorySeeder from './src/db/seeders/Shop/CategorySeeder.ts';
import ProductSeeder from './src/db/seeders/Shop/ProductSeeder.ts';
import {createShopCategoryFactory} from './src/db/factories/Shop/CategoryFactory.ts';
import {createShopProductFactory} from './src/db/factories/Shop/ProductFactory.ts';
import {Contact} from './src/models/Contact.ts';
import {createContactFactory} from './src/db/factories/ContactFactory.ts';
import {createProductFactory} from './src/db/factories/ProductFactory.ts';
import {Product} from './src/models/Product.ts';
import {createElement} from 'react';
import {renderToString} from 'react-dom/server';
import Show from './resources/js/pages/contacts/show.tsx';
assert.equal(process.env.MIGRATION_DATABASE_URL??'','');
// The generated model seeders read nothing from their context.
const seeding=undefined as never;
const envelope={kind:'command' as const,actor:{kind:'system' as const,policy:'fixture.generated-models'}};
function nativeDuplicate(error:unknown):boolean{
 if(error instanceof PersistenceError)return error.code==='DATABASE_UNIQUE_CONSTRAINT'&&nativeDuplicate(error.cause);
 if(error instanceof AggregateError)return error.errors.length>0&&error.errors.every(nativeDuplicate);
 if(error===null||typeof error!=='object')return false;
 const code=Reflect.get(error,'code'),errno=Reflect.get(error,'errno');
 return errno==='23505'||code==='23505';
}
let owner:Awaited<ReturnType<typeof bootApplication>>['application']|undefined;const errors:unknown[]=[];
try{
 const app=await bootApplication(definition, {migrate:false,mode:'command'});owner=app.application;
 const id=crypto.randomUUID();
 // Both generated Product models are compiled, without requesting unregistered definitions.
 assert.equal(Product.name,'Product');
 assert.equal(createProductFactory(()=>({id:23})).make().id,23);
 await app.invoke(envelope,async({database})=>{
  await DB.run(database,async()=>{
   const leadFactory=createNativeLeadFactory(()=>({id}));
   assert.equal((await leadFactory.create()).id,id);
   assert.equal((await NativeLead.find(id))?.get("id"),id);
  });
 });
 // Expected native duplicate failure ends its invocation; unrelated workflow gets a new one.
 await assert.rejects(()=>app.invoke(envelope,({database})=>database.model(NativeLead).create({id})),nativeDuplicate);
 await app.invoke(envelope,async({database})=>{
  await database.transaction(async tx=>{
   await DB.run(tx,async()=>{await CategorySeeder(seeding);await ProductSeeder(seeding);});
   const categories=tx.model(ShopCategory);
   const products=tx.model(ShopProduct);
   const category=await categories.where({name:createShopCategoryFactory().make().name}).first();
   const product=await products.where({name:createShopProductFactory().make().name}).first();
   assert.ok(category && product);
   await product.update({category_id:category.get('id')});
   const page=await products.query().with('category').paginate({page:1,perPage:10});
   assert.equal(page.data.length,1);
   assert.equal(page.data[0]?.loaded<ShopCategory>('category')?.get('name'),category.get('name'));
  });
  await DB.run(database,()=>StockItemSeeder(seeding));
  const items=database.model(StockItem);
  const fixture=await items.where({name:'StockItem example'}).first();
  assert.ok(fixture);
  const seededSku=fixture.get('sku');
  assert.match(seededSku,/^[0-9a-f-]{36}$/);
  await database.transaction(tx=>DB.run(tx,()=>StockItemSeeder(seeding)));
  assert.equal(await items.where({name:'StockItem example'}).count(),1);
  assert.equal((await items.find(seededSku))?.get('name'),'StockItem example');
  const item=await DB.run(database,()=>createStockItemFactory().state({sku:'blue-001'}).create());
  assert.ok(item instanceof StockItem);
  assert.equal(item.id,'blue-001');
  assert.equal((await items.find(item.id))?.get('sku'),'blue-001');
  const counters=database.model(Counter);
  const table=database.table(defineTable<{id:number},'id'>({name:'counters',primaryKey:'id',columns:['id']}));
  await table.create({id:17});assert.equal((await counters.find(17))?.get('id'),17);
  await database.execute({text:'INSERT INTO counters DEFAULT VALUES',params:[]});
  const numericRows=await table.get();assert.equal(numericRows.length,2);
  const generated=numericRows.find(row=>row.id!==17);assert.ok(generated);
  assert.ok(Number.isSafeInteger(generated.id)&&generated.id>0);
  const assigned=await counters.find(generated.id);assert.ok(assigned);
  assert.throws(()=>assigned.fill({id:9999}),/Cannot assign "id" to Counter/);assert.equal(assigned.toObject().id,generated.id);
  assert.equal(await counters.find(9999),null);
  const contacts=database.model(Contact);
  const contactFactory=createContactFactory(()=>({id:crypto.randomUUID(),name:'Příliš žluťoučký'}));
  const made=await DB.run(database,()=>contactFactory.create());
  const person=await contacts.findOrFail(made.id);
  assert.equal((await contacts.find(person.toObject().id))?.toObject().name,'Příliš žluťoučký');
  await person.update({name:'Updated <contact>'});
  const stored=await contacts.find(person.toObject().id);assert.equal(stored?.toObject().name,'Updated <contact>');
  const html=renderToString(createElement(Show,{title:stored?.toObject().name??''}));
  assert.ok(html.includes('Updated &lt;contact&gt;'));
 });
}catch(error){errors.push(error);}
if(owner)try{const stopped=await owner.stop({reason:'Generated model contract complete'});if(!stopped.successful)throw new Error('Generated model owner did not stop cleanly',{cause:stopped});}catch(error){errors.push(error);}
if(errors.length===1)throw errors[0];if(errors.length>1)throw new AggregateError(errors,'Generated model contract and cleanup failed.');
console.log(JSON.stringify({generatedModel:true,explicitRegistration:true,typedTable:true,uuidWrite:true,modelFactoryModuleMigrationViewWorkflow:true}));
`,
		);
		assert.match(
			await run(['model-contract.ts']),
			/"modelFactoryModuleMigrationViewWorkflow":true/,
		);
		// docs/migrations.md: a seeder that writes an application model runs from the demo seed.
		await run([cli, 'make:seeder', 'Catalog']);
		await writeFile(
			join(fixture.app, 'src/db/seeders/CatalogSeeder.ts'),
			`import type { SeedContext } from "@getstrata/framework/application";
import { StockItem } from "../../models/StockItem.ts";

export default async function CatalogSeeder(_context: SeedContext): Promise<void> {
  await StockItem.firstOrCreate({ sku: "seeded-001" }, { name: "Seeded stock item" });
}
`,
		);
		const migratePath = join(fixture.app, 'src/db/seed.ts');

		const migrateSource = await readFile(migratePath, 'utf8');

		const seedSignature = 'export default async function seed({ accounts }: SeedContext) {';

		assert.ok(migrateSource.includes(seedSignature));
		await writeFile(
			migratePath,
			`import CatalogSeeder from "./seeders/CatalogSeeder.ts";\n${migrateSource.replace(
				seedSignature,
				'export default async function seed(context: SeedContext) {\n  await CatalogSeeder(context);\n  const { accounts } = context;',
			)}`,
		);
		assert.match(await run(['run', 'db:seed']), /Created demo@example\.com\./);
		await run([cli, 'db:seed', 'Catalog']);
		await writeFile(
			join(fixture.app, 'seed-contract.ts'),
			`import assert from 'node:assert/strict';
import {bootApplication} from '@getstrata/framework/application';import definition from '${applicationSpecifier()}';
import {StockItem} from './src/models/StockItem.ts';
const app=await bootApplication(definition, {migrate:false,mode:'command'});
try{
 await app.invoke({kind:'command',actor:{kind:'system',policy:'fixture.generated-seed'}},async({database})=>{
  assert.equal((await database.model(StockItem).find('seeded-001'))?.toObject().sku,'seeded-001');
 });
}finally{await app.application.stop();}
console.log('seeder workflow passed');
`,
		);
		assert.match(await run(['seed-contract.ts']), /seeder workflow passed/);
		await writeFile(
			join(fixture.app, 'resource-contract.ts'),
			`import assert from 'node:assert/strict';
import {bootApplication} from '@getstrata/framework/application';import definition from '${applicationSpecifier()}';
import { ShopWidget } from './src/models/Shop/Widget.ts';

const origin = process.env.APP_URL;
const app = await bootApplication(definition, { migrate: false, mode: 'http', server: { port: Number(new URL(origin).port), hostname: '127.0.0.1' } });
try {
  const root = '/api/v1/shop-widgets';
  const auth = '/api/v1/auth';
  const cookies = new Map<string, string>();
  let token = '';

  function rememberCookies(response: Response) {
    for (const header of response.headers.getSetCookie()) {
      const cookie = header.split(';')[0];
      cookies.set(cookie.split('=')[0], cookie);
    }
  }

  function send(path: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET', body?: object, id?: string, tag?: string) {
    const request = new Request(origin + path + (id ? '/' + id : ''), {
      method,
      headers: {
        origin, cookie: [...cookies.values()].join('; '), 'x-csrf-token': token,
        ...(body && { 'content-type': 'application/json' }),
        ...(tag && { 'if-match': tag }),
      },
      body: body && JSON.stringify(body),
    });
    return fetch(request);
  }

  assert.equal((await send(root)).status, 401);
  const csrf = await send(auth + '/csrf');
  assert.equal(csrf.status, 200);
  rememberCookies(csrf);
  token = (await csrf.json()).token;
  const login = await send(auth + '/login', 'POST', { email: 'demo@example.com', password: 'StrataDemo!ChangeMe' });
  assert.equal(login.status, 200, await login.clone().text());
  rememberCookies(login);
  const sessionCsrf = await send(auth + '/csrf');
  assert.equal(sessionCsrf.status, 200);
  rememberCookies(sessionCsrf);
  token = (await sessionCsrf.json()).token;

  if (process.argv[2] === 'denied') {
    await app.invoke({ kind: 'command', actor: { kind: 'system', policy: 'fixture.resource' } }, async ({ database }) => {
      const seed = await database.model(ShopWidget).create({ name: 'Guarded widget' });
      const id = String(seed.id);
      assert.equal((await send(root)).status, 403);
      assert.equal((await send(root, 'POST', { name: 'Forbidden' })).status, 403);
      assert.equal((await send(root, 'GET', undefined, id)).status, 404);
      assert.equal((await send(root, 'PATCH', { name: 'Forbidden' }, id)).status, 404);
      assert.equal((await send(root, 'DELETE', undefined, id)).status, 404);
      await seed.delete();
    });
  } else {
    assert.equal((await send(root, 'POST', { name: '' })).status, 422);
    const created = await send(root, 'POST', { name: 'Original', id: 1200, workspace_id: 999 });
    assert.equal(created.status, 201);
    const widget = await created.json();
    assert.equal(typeof widget.id, 'number');
    assert.notEqual(widget.id, 1200);
    assert.deepEqual(widget, { id: widget.id, name: 'Original' });
    const page = await send(root + '?page=1&per_page=1');
    assert.equal(page.status, 200);
    assert.deepEqual(await page.json(), {
      data: [widget], meta: { page: 1, per_page: 1, total: 1, last_page: 1 },
    });
    const id = String(widget.id);
    const record = await send(root, 'GET', undefined, id);
    assert.equal(record.status, 200);
    assert.deepEqual(await record.json(), widget);
    const tag = record.headers.get('etag');
    assert.ok(tag);
    const updated = await send(root, 'PATCH', { name: 'Updated' }, id, tag);
    assert.equal(updated.status, 200);
    assert.deepEqual(await updated.json(), { id: widget.id, name: 'Updated' });
    assert.equal((await send(root, 'PATCH', { name: 'Updated' }, id)).status, 200);
    assert.equal((await send(root, 'DELETE', undefined, id, tag)).status, 412);
    const refreshed = await send(root, 'GET', undefined, id);
    const currentTag = refreshed.headers.get('etag');
    assert.ok(currentTag && currentTag !== tag);
    assert.equal((await send(root, 'DELETE', undefined, id, currentTag)).status, 204);
    assert.equal((await send(root, 'GET', undefined, id)).status, 404);
  }
} finally {
  await app.application.stop();
}
console.log('generated resource policy and CRUD passed');
`,
		);
		const served = {
			APP_URL: `http://127.0.0.1:${await availablePort('Model resource origin probe failed.')}`,
		};

		assert.match(
			await run(['resource-contract.ts', 'denied'], 0, false, served),
			/generated resource policy and CRUD passed/,
		);
		const widgetPolicy = join(fixture.app, 'src/policies/Shop/WidgetPolicy.ts');

		const adminPolicy = await readFile(widgetPolicy, 'utf8');

		assert.equal(adminPolicy.split('return isGlobalAdmin(user);').length, 6);
		// These test-only grants belong to the authored app, after default denial is verified.
		await writeFile(
			widgetPolicy,
			adminPolicy.replaceAll('return isGlobalAdmin(user);', 'return user !== null;'),
		);
		assert.match(
			await run(['resource-contract.ts'], 0, false, served),
			/generated resource policy and CRUD passed/,
		);
		supervisor.check();
	} catch (error) {
		failures.push(error);
	} finally {
		try {
			await fixture.close();
		} catch (error) {
			failures.push(error);
		}

		supervisor.release();
	}
	throwFailures(failures, 'Generated model verification and cleanup failed.');
	passed.push(database);
	console.log(
		`PASS generated CLI/model/factory/module/resource/UUID migration/explicit registration ${database}`,
	);
}

assert.deepEqual(passed, [...databases]);
console.log(
	JSON.stringify({
		modelGenerator: true,
		resourceGenerator: true,
		databases: passed,
		scopedModels: true,
		noImplicitMigration: true,
	}),
);
