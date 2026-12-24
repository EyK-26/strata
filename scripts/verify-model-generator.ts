import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createChildSupervisor, throwFailures } from '../tests/helpers/childSupervisor';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';
import { withIsolatedPostgres } from '../tests/helpers/isolatedPostgres';

import { applicationSpecifier } from './generated-app.ts';

const databases = ['postgres'] as const;

const passed: string[] = [];

for (const database of databases) {
	const fixture = await createGeneratedSecurityApp(
		'none',
		[
			'--frontend=react',
			'--auth=cookie',
			'--tenancy=none',
			'--cache=array',
			'--queue=sync',
			'--mail=log',
			'--no-scim',
			'--no-metrics',
			'--no-docker',
		],
		{ assurance: false },
	);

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
		TENANCY_DRIVER: 'none',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		MAIL_DRIVER: 'log',
		APP_URL: 'http://localhost:3000',
		CSRF_TARGET_ORIGIN: undefined,
	};

	const failures: unknown[] = [];

	const supervisor = createChildSupervisor({
		interruption: 'Installed model verification interrupted by SIGTERM.',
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
			failure: 'Installed model child exit/output collection failed.',
		});

		return output;
	}

	const cli = join(fixture.app, 'node_modules/.bin/strata');

	try {
		assert.match(await run([cli, 'help']), /make:model/);
		const migrations = join(fixture.app, 'src/db/migrations');

		const initialMigrations = await readdir(migrations);

		const registerPath = join(fixture.app, 'src/models/register.ts');

		const registerBefore = await readFile(registerPath, 'utf8');

		await run([cli, 'make:model', 'Native/Lead', '--table=native_records', '--key-type=string']);
		await run([cli, 'make:factory', 'Native/Lead']);
		await run([cli, 'make:model', 'Counter']);
		for (const name of [
			'Person',
			'Company',
			'Fish',
			'News',
			'SalesPerson',
			'Billing/Child',
			'HTTPStatus',
		]) {
			await run([cli, 'make:model', name]);
		}

		await writeFile(
			join(fixture.app, 'inflection-contract.ts'),
			`import assert from 'node:assert/strict';
import {modelTable} from '@getstrata/core/database/model';
import {foreignKeyFromTable,pivotTableName,pluralize,singularize} from '@getstrata/core/database/inflection';
import {Person} from './src/models/Person.ts';
import {Company} from './src/models/Company.ts';
import {Fish} from './src/models/Fish.ts';
import {News} from './src/models/News.ts';
import {SalesPerson} from './src/models/SalesPerson.ts';
import {BillingChild} from './src/models/Billing/Child.ts';
import {HttpStatus} from './src/models/HttpStatus.ts';
for(const [model,table,key] of [
 [Person,'people','person_id'],[Company,'companies','company_id'],
 [Fish,'fish','fish_id'],[News,'news','news_id'],
 [SalesPerson,'sales_people','sales_person_id'],[BillingChild,'billing_children','billing_child_id'],
 [HttpStatus,'http_statuses','http_status_id'],
] as const){
 assert.equal(modelTable(model).name,table,'Installed CLI and ORM must use the same table naming rules.');
 assert.equal(foreignKeyFromTable(table),key);
 assert.equal(pluralize(singularize(table)),table);
}
assert.equal(pivotTableName(modelTable(Person).name,modelTable(Company).name),'company_person');
assert.equal(pivotTableName(modelTable(Fish).name,modelTable(SalesPerson).name),'fish_sales_person');
console.log('installed inflection contract passed');
`,
		);
		assert.match(await run(['inflection-contract.ts']), /installed inflection contract passed/);
		assert.deepEqual(await readdir(migrations), initialMigrations);
		assert.equal(await readFile(registerPath, 'utf8'), registerBefore);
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
		// Factories consume the edited model record; module generation also honors an app-owned path.
		const configPath = join(fixture.app, 'strata.config.ts');

		const configBefore = await readFile(configPath, 'utf8');

		assert.equal(configBefore.split('modulesDirectory: "./src/modules"').length, 2);
		await writeFile(
			configPath,
			configBefore.replace(
				'modulesDirectory: "./src/modules"',
				'modulesDirectory: "./src/features"',
			),
		);
		try {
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
			await run([cli, 'make:module', 'Product']);
			assert.equal(
				await readFile(productFactoryPath, 'utf8'),
				productFactory,
				'Module generation preserves the factory made first.',
			);
			assert.ok(
				await Bun.file(join(fixture.app, 'src/features/product/models/Product.ts')).exists(),
			);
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
		} finally {
			await writeFile(configPath, configBefore);
		}
		// make:module writes its table's migration; the model and factory generators write none.
		assert.deepEqual(
			(await readdir(migrations))
				.filter((name) => !initialMigrations.includes(name))
				.map((name) => name.replace(/^\d{14}_/, '')),
			['create_products.ts'],
		);
		assert.match(await run([cli, 'make:controller', '--help']), /--model/);
		assert.match(
			await run([cli, 'make:controller', 'Missing', '--resource', '--model', 'Unknown'], 1),
			/Model Unknown was not found/,
		);
		assert.equal(
			await Bun.file(join(fixture.app, 'src/http/controllers/MissingController.ts')).exists(),
			false,
		);
		await run([cli, 'make:controller', 'ContactController', '--resource', '--model', 'Contact']);
		// A second, namespaced model pair exercises the complete generated catalog.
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
			`table.foreignId("category_id", "integer").nullable().constrained("shop_categories");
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
		await run([
			cli,
			'make:controller',
			'Shop/ProductController',
			'--resource',
			'--model=Shop/Product',
		]);
		await run([cli, 'make:model', 'Shop/Item', '-m']);
		await run([cli, 'make:controller', 'Ops/ItemController', '--resource', '--model=Shop/Item']);
		await run([
			cli,
			'make:model',
			'StockItem',
			'-mfsc',
			'--resource',
			'--key-type=string',
			'--primary-key=sku',
		]);
		assert.ok((await readdir(migrations)).some((name) => name.endsWith('_create_stock_items.ts')));
		assert.equal(
			await readFile(registerPath, 'utf8'),
			registerBefore,
			'Generation must leave application registration unchanged.',
		);
		const policyRegistry = join(fixture.app, 'src/policies/register.ts');

		const apiRegistry = join(fixture.app, 'src/routes/api.ts');

		const policyBefore = await readFile(policyRegistry, 'utf8');

		const apiBefore = await readFile(apiRegistry, 'utf8');

		assert.match(await run([cli, 'make:resource', '--help']), /--crud/);
		assert.match(
			await run([cli, 'make:resource', 'Shop/Widget', '--crud']),
			/Added \/shop-widgets to src\/routes\/api\.ts/,
		);
		assert.equal(await readFile(registerPath, 'utf8'), registerBefore);
		assert.equal(await readFile(policyRegistry, 'utf8'), policyBefore);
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
				/1 pass/,
			);
		}, 'model_resource');
		// Register the generated class so the application can bind its table metadata.
		const modelDeclaration = 'export const modelDefinitions = Object.freeze([';

		assert.equal(registerBefore.split(modelDeclaration).length, 2);
		await writeFile(
			registerPath,
			`import { NativeLead } from './Native/Lead.ts';\nimport { Counter } from './Counter.ts';\nimport { Contact } from './Contact.ts';\nimport { StockItem } from './StockItem.ts';\nimport { ShopCategory } from './Shop/Category.ts';\nimport { ShopProduct } from './Shop/Product.ts';\nimport { ShopItem } from './Shop/Item.ts';\n` +
				registerBefore.replace(
					modelDeclaration,
					`${modelDeclaration}NativeLead, Counter, Contact, StockItem, ShopItem, ShopProduct, ShopCategory, `,
				),
		);
		await run([cli, 'make:view', 'contacts/show']);
		await run([cli, 'make:migration', 'create_native_records']);
		const beforeDuplicate = (await readdir(join(fixture.app, 'src'), { recursive: true })).sort();

		assert.match(
			await run([cli, 'make:model', 'Duplicate', '--table=native_records', '-mfsc'], 1),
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
			`import type { Migration } from "@getstrata/core/database/migrations/types";
import { Schema } from "@getstrata/core/database/schema";
const migration: Migration = {
  name: "${migrationName.slice(0, -3)}",
  up: (db) => Schema.run(db, (schema) => {
    schema.create("native_records", (table) => { table.uuid("id").primary(); });
    schema.create("counters", (table) => { table.id(); });
    schema.create("workflow_contacts", (table) => { table.uuid("id").primary(); table.string("name"); });
  }),
  down: (db) => Schema.run(db, (schema) => {
    schema.drop("workflow_contacts"); schema.drop("counters"); schema.drop("native_records");
  }),
};
export default migration;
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

		const stockModule = join(fixture.app, 'src/modules/stock-items');

		await mkdir(stockModule, { recursive: true });
		await writeFile(
			join(stockModule, 'index.ts'),
			`import type { AppModule } from "@getstrata/bootstrap/contracts";
import { defineRoutes, get, post } from "@getstrata/bootstrap/routes";
import {
  SaveStockItemRequest,
  StockItemController,
  toStockItemResource,
} from "../../http/controllers/StockItemController.ts";

export default {
  name: "stock-items",
  routes: defineRoutes({
    list: get("/stock-items", [StockItemController, "index"], {
      output: toStockItemResource,
      pagination: true,
    }),
    store: post("/stock-items", [StockItemController, "store"], {
      input: SaveStockItemRequest,
      output: toStockItemResource,
      status: 201,
    }),
  }),
} satisfies AppModule;
`,
		);
		const catalogModule = join(fixture.app, 'src/modules/resource-catalog');

		await mkdir(catalogModule, { recursive: true });
		await writeFile(
			join(catalogModule, 'index.ts'),
			`import type { AppModule } from '@getstrata/bootstrap/contracts';
import { defineRoutes, del, get, patch, post } from '@getstrata/bootstrap/routes';
import { definePolicies, Policy } from '@getstrata/core/auth/policy';
import { ContactController, SaveContactRequest, toContactResource } from '../../http/controllers/ContactController.ts';
import { ItemController, SaveItemRequest, toShopItemResource } from '../../http/controllers/Ops/ItemController.ts';
import { Contact } from '../../models/Contact.ts';
import { ShopItem } from '../../models/Shop/Item.ts';

class CatalogPolicy extends Policy {
  override viewAny() { return true; }
  override create() { return true; }
  override view() { return true; }
  override update() { return true; }
  override delete() { return true; }
}

export default {
  name: 'resource-catalog',
  policies: definePolicies({ catalog: new CatalogPolicy() }),
  routes: defineRoutes({
    contactsList: get('/catalog-contacts', [ContactController, 'index'], { policy: { resource: 'catalog', action: 'viewAny' }, output: toContactResource, pagination: true }),
    contactsStore: post('/catalog-contacts', [ContactController, 'store'], { policy: { resource: 'catalog', action: 'create' }, input: SaveContactRequest, output: toContactResource, status: 201 }),
    contactsShow: get('/catalog-contacts/:id', [ContactController, 'show'], { model: Contact, policy: { resource: 'catalog', action: 'view' }, output: toContactResource, etag: true }),
    contactsUpdate: patch('/catalog-contacts/:id', [ContactController, 'update'], { model: Contact, policy: { resource: 'catalog', action: 'update' }, requireIfMatch: true, input: SaveContactRequest, output: toContactResource }),
    contactsDestroy: del('/catalog-contacts/:id', [ContactController, 'destroy'], { model: Contact, policy: { resource: 'catalog', action: 'delete' }, requireIfMatch: true, status: 204 }),
    itemsList: get('/catalog-items', [ItemController, 'index'], { policy: { resource: 'catalog', action: 'viewAny' }, output: toShopItemResource, pagination: true }),
    itemsStore: post('/catalog-items', [ItemController, 'store'], { policy: { resource: 'catalog', action: 'create' }, input: SaveItemRequest, output: toShopItemResource, status: 201 }),
    itemsShow: get('/catalog-items/:id', [ItemController, 'show'], { model: ShopItem, policy: { resource: 'catalog', action: 'view' }, output: toShopItemResource, etag: true }),
    itemsUpdate: patch('/catalog-items/:id', [ItemController, 'update'], { model: ShopItem, policy: { resource: 'catalog', action: 'update' }, requireIfMatch: true, input: SaveItemRequest, output: toShopItemResource }),
    itemsDestroy: del('/catalog-items/:id', [ItemController, 'destroy'], { model: ShopItem, policy: { resource: 'catalog', action: 'delete' }, requireIfMatch: true, status: 204 }),
  }),
} satisfies AppModule;
`,
		);
		await writeFile(
			join(fixture.app, 'model-contract.ts'),
			`import assert from 'node:assert/strict';
import {routeHandler} from '@getstrata/bootstrap/testing';
import type {Application} from '@getstrata/core/contracts/application';
import {PersistenceError} from '@getstrata/core/database/errors';
import {DB,modelTable} from '@getstrata/core/database/model';
import {defineTable} from '@getstrata/core/database/table';
import {bootstrapApp} from '${applicationSpecifier()}';
import {NativeLead} from './src/models/Native/Lead.ts';
import {createNativeLeadFactory} from './src/db/factories/Native/LeadFactory.ts';
import {Counter} from './src/models/Counter.ts';
import {StockItem} from './src/models/StockItem.ts';
import {StockItemController,toStockItemResource} from './src/http/controllers/StockItemController.ts';
import {createStockItemFactory} from './src/db/factories/StockItemFactory.ts';
import {StockItemSeeder} from './src/db/seeders/StockItemSeeder.ts';
import {ShopCategory} from './src/models/Shop/Category.ts';
import {ShopProduct} from './src/models/Shop/Product.ts';
import {CategorySeeder} from './src/db/seeders/Shop/CategorySeeder.ts';
import {ProductSeeder} from './src/db/seeders/Shop/ProductSeeder.ts';
import {createShopCategoryFactory} from './src/db/factories/Shop/CategoryFactory.ts';
import {createShopProductFactory} from './src/db/factories/Shop/ProductFactory.ts';
import {Contact} from './src/models/Contact.ts';
import {createContactFactory} from './src/db/factories/ContactFactory.ts';
import {createProductFactory} from './src/db/factories/ProductFactory.ts';
import {Product} from './src/features/product/models/Product.ts';
import {htmlResponse} from '@getstrata/core/view';
import {createElement} from 'react';
import {renderToString} from 'react-dom/server';
import Show from './resources/js/Pages/Contacts/Show.tsx';
assert.equal(process.env.MIGRATION_DATABASE_URL??'','');
const envelope={kind:'command' as const,actor:{kind:'system' as const,policy:'fixture.generated-models'}};
function nativeDuplicate(error:unknown):boolean{
 if(error instanceof PersistenceError)return error.code==='DATABASE_UNIQUE_CONSTRAINT'&&nativeDuplicate(error.cause);
 if(error instanceof AggregateError)return error.errors.length>0&&error.errors.every(nativeDuplicate);
 if(error===null||typeof error!=='object')return false;
 const code=Reflect.get(error,'code'),errno=Reflect.get(error,'errno');
 return errno==='23505'||code==='23505';
}
let owner:Application|undefined;const errors:unknown[]=[];
try{
 const app=await bootstrapApp({migrate:false,mode:'command',onConstructed:application=>{owner=application;return undefined;}});
 const stockItemRoute=routeHandler(app.routes,'/api/v1/stock-items');
 const stockUrl='http://localhost:3000/api/v1/stock-items';
 const post=routeHandler(app.routes,'/api/v1/stock-items','POST');
 const csrfPath='/api/v1/auth/csrf';
 const csrf=await routeHandler(app.routes,csrfPath)(new Request('http://localhost:3000'+csrfPath));
 assert.equal(csrf.status,200);
 const cookie=csrf.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
 const {token}=await csrf.json();
 for(const [suffix, kind] of [['contacts', 'string'], ['items', 'number']] as const){
  const path='/api/v1/catalog-'+suffix;
  const origin='http://localhost:3000';
  const send=async(method: 'GET'|'POST'|'PATCH'|'DELETE', id?:string, body?:object, etag?:string)=>{
   const url=origin+path+(id?'/'+id:method==='GET'?'?page=1&per_page=1':'');
   const headers={cookie, origin, 'x-csrf-token':token, ...(body?{'content-type':'application/json'}:{}), ...(etag?{[method==='GET'?'if-none-match':'if-match']:etag}:{})};
   const request=new Request(url,{method,headers,body:body?JSON.stringify(body):undefined});
   const route=id?path+'/:id':path;
   return routeHandler(app.routes,route,method)(Object.assign(request,{params:{id}}));
  };
  assert.equal((await send('POST',undefined,{name:''})).status,422);
  const stored=await send('POST',undefined,{name:'Stock',id:'untrusted',tenant_id:999});
  assert.equal(stored.status,201);
  const initial=await stored.json();
  assert.equal(typeof initial.id,kind);
  assert.deepEqual(initial,{id:initial.id,name:'Stock'});
  const id=String(initial.id);
  const listing=await send('GET');
  assert.equal(listing.status,200);
  assert.deepEqual(await listing.json(),{data:[initial],meta:{page:1,per_page:1,total:1,last_page:1}});
  const shown=await send('GET',id);
  assert.equal(shown.status,200);
  assert.deepEqual(await shown.json(),initial);
  const firstTag=shown.headers.get('etag');
  assert.ok(firstTag && firstTag.startsWith('"') && firstTag.endsWith('"'));
  assert.equal((await send('GET',id,undefined,firstTag)).status,304);
  assert.equal((await send('PATCH',id,{name:'missing precondition'})).status,412);
  const updated=await send('PATCH',id,{name:'Updated',id:'replacement'},firstTag);
  assert.equal(updated.status,200);
  assert.deepEqual(await updated.json(),{id:initial.id,name:'Updated'});
  assert.equal((await send('PATCH',id,{name:'Stale'},firstTag)).status,412);
  assert.equal((await send('DELETE',id,undefined,firstTag)).status,412);
  const refreshed=await send('GET',id,undefined,firstTag);
  assert.equal(refreshed.status,200);
  const nextTag=refreshed.headers.get('etag');
  assert.ok(nextTag && nextTag!==firstTag);
  assert.equal((await send('DELETE',id,undefined,nextTag)).status,204);
  assert.equal((await send('GET',id)).status,404);
 }
 const send=(name:string)=>post(new Request(stockUrl,{method:'POST',headers:{'content-type':'application/json',origin:'http://localhost:3000',cookie,'x-csrf-token':token},body:JSON.stringify({sku:'injected',tenant_id:4,name})}));
 assert.equal((await send('')).status,422);
 assert.equal((await send('widget')).status,201);
 const listed=await stockItemRoute(new Request(stockUrl));
 assert.equal(listed.status,200);
 const listing=await listed.json();
 assert.equal(listing.data[0].name,'widget');
 assert.notEqual(listing.data[0].sku,'injected');
 assert.deepEqual(Object.keys(listing.data[0]).sort(),['name','sku']);
 await app.invoke(envelope,async({database})=>{
  const items=database.model(StockItem);
  const record=await items.find(listing.data[0].sku);
  assert.ok(record);
  const controller=new StockItemController();
  assert.equal(controller.show({record} as never),record);
  const updated=await controller.update({record,input:{name:'renamed'}} as never);
  assert.deepEqual(toStockItemResource(updated),{sku:listing.data[0].sku,name:'renamed'});
  assert.equal((await items.find(listing.data[0].sku))?.toObject().name,'renamed');
  await controller.destroy({record} as never);
  assert.equal(await items.find(listing.data[0].sku),null);
 });
 const id=crypto.randomUUID();
 // Both generated Product models are compiled, without requesting unregistered definitions.
 assert.equal(Product.name,'Product');
 assert.equal(createProductFactory(()=>({id:23})).make().id,23);
 await app.invoke(envelope,async({database})=>{
  assert.equal(modelTable(NativeLead).name,'native_records');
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
   await CategorySeeder(tx);
   await ProductSeeder(tx);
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
  await StockItemSeeder(database);
  const items=database.model(StockItem);
  const fixture=await items.where({name:'StockItem example'}).first();
  assert.ok(fixture);
  const seededSku=fixture.get('sku');
  assert.match(seededSku,/^[0-9a-f-]{36}$/);
  await database.transaction(tx=>StockItemSeeder(tx));
  assert.equal(await items.where({name:'StockItem example'}).count(),1);
  assert.equal((await items.find(seededSku))?.get('name'),'StockItem example');
  const item=await DB.run(database,()=>createStockItemFactory().state({sku:'blue-001'}).create());
  assert.ok(item instanceof StockItem);
  assert.equal(item.id,'blue-001');
  assert.equal((await items.find(item.id))?.get('sku'),'blue-001');
  const counters=database.model(Counter);
  const table=database.table(defineTable<{id:number},'id'>({name:'counters',primaryKey:'id',columns:['id']}));
  assert.equal(modelTable(Counter).name,'counters');
  await table.create({id:17});assert.equal((await counters.find(17))?.get('id'),17);
  await database.execute({text:'INSERT INTO counters DEFAULT VALUES',params:[]});
  const numericRows=await table.get();assert.equal(numericRows.length,2);
  const generated=numericRows.find(row=>row.id!==17);assert.ok(generated);
  assert.ok(Number.isSafeInteger(generated.id)&&generated.id>0);
  const assigned=await counters.find(generated.id);assert.ok(assigned);
  assigned.fill({id:9999});assert.equal(assigned.toObject().id,generated.id);
  assert.equal(await counters.find(9999),null);
  const contacts=database.model(Contact);
  const contactFactory=createContactFactory(()=>({id:crypto.randomUUID(),name:'Příliš žluťoučký'}));
  const made=await DB.run(database,()=>contactFactory.create());
  const person=await contacts.findOrFail(made.id);
  assert.equal((await contacts.find(person.toObject().id))?.toObject().name,'Příliš žluťoučký');
  await person.update({name:'Updated <contact>'});
  const stored=await contacts.find(person.toObject().id);assert.equal(stored?.toObject().name,'Updated <contact>');
  const html=renderToString(createElement(Show,{data:{title:stored?.toObject().name,message:'Příliš žluťoučký'}}));
  assert.equal(htmlResponse(html).headers.get('content-type'),'text/html; charset=utf-8');
  assert.ok(html.includes('Updated &lt;contact&gt;'));assert.ok(html.includes('Příliš žluťoučký'));
 });
}catch(error){errors.push(error);}
if(owner)try{const stopped=await owner.stop({reason:'Generated model contract complete'});if(!stopped.successful)throw new Error('Generated model owner did not stop cleanly',{cause:stopped});}catch(error){errors.push(error);}
if(errors.length===1)throw errors[0];if(errors.length>1)throw new AggregateError(errors,'Generated model contract and cleanup failed.');
console.log(JSON.stringify({installedModel:true,explicitRegistration:true,typedTable:true,uuidWrite:true,modelFactoryModuleMigrationViewWorkflow:true,modelAwareResourceRoutes:true}));
`,
		);
		const tsconfigPath = join(fixture.app, 'tsconfig.json');

		const tsconfig = await Bun.file(tsconfigPath).json();

		tsconfig.include.push('model-contract.ts');
		await writeFile(tsconfigPath, JSON.stringify(tsconfig));
		await run(['run', 'check']);
		assert.match(await run(['model-contract.ts']), /"modelAwareResourceRoutes":true/);
		// GENERATORS.md: a seeder that writes an application model runs from the demo seed.
		await run([cli, 'make:seeder', 'Catalog']);
		await writeFile(
			join(fixture.app, 'src/db/seeders/CatalogSeeder.ts'),
			`import { DB } from "@getstrata/core/database/model";
import type { DatabaseSession, TransactionSession } from "@getstrata/core/database/session";
import { StockItem } from "../../models/StockItem.ts";

export async function CatalogSeeder(selected: DatabaseSession | TransactionSession): Promise<void> {
  await DB.run(selected, () => StockItem.firstOrCreate({ sku: "seeded-001" }, { name: "Seeded stock item" }));
}
`,
		);
		const migratePath = join(fixture.app, 'src/db/seed.ts');

		const migrateSource = await readFile(migratePath, 'utf8');

		const seedBody =
			/const writeSeed = async \(\s*_?selected: DatabaseSession \| TransactionSession,?\s*\) => \{/;

		assert.match(migrateSource, seedBody);
		await writeFile(
			migratePath,
			`import { CatalogSeeder } from "./seeders/CatalogSeeder.ts";\n${migrateSource.replace(
				seedBody,
				'const writeSeed = async (selected: DatabaseSession | TransactionSession) => {\n await CatalogSeeder(selected);',
			)}`,
		);
		assert.match(await run(['run', 'db:seed:demo']), /Created demo@example\.com\./);
		await run([cli, 'db:seed', 'Catalog']);
		await writeFile(
			join(fixture.app, 'seed-contract.ts'),
			`import assert from 'node:assert/strict';
import {bootstrapApp} from '${applicationSpecifier()}';
import {StockItem} from './src/models/StockItem.ts';
import {StockItemController} from './src/http/controllers/StockItemController.ts';
const app=await bootstrapApp({migrate:false,mode:'command'});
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
import { routeHandler } from '@getstrata/bootstrap/testing';
import { bootstrapApp } from '${applicationSpecifier()}';
import { ShopWidget } from './src/models/Shop/Widget.ts';

const app = await bootstrapApp({ migrate: false, mode: 'command' });
try {
  const origin = 'http://localhost:3000';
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
    const route = id ? path + '/:id' : path.split('?')[0];
    return routeHandler(app.routes, route, method)(Object.assign(request, { params: { id } }));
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
    const created = await send(root, 'POST', { name: 'Original', id: 1200, tenant_id: 999 });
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
		assert.match(
			await run(['resource-contract.ts', 'denied']),
			/generated resource policy and CRUD passed/,
		);
		const widgetPolicy = join(fixture.app, 'src/policies/Shop/WidgetPolicy.ts');

		const denyPolicy = await readFile(widgetPolicy, 'utf8');

		assert.equal(denyPolicy.split('return false;').length, 6);
		// These test-only grants belong to the authored app, after default denial is verified.
		await writeFile(widgetPolicy, denyPolicy.replaceAll('return false;', 'return _user !== null;'));
		assert.match(await run(['resource-contract.ts']), /generated resource policy and CRUD passed/);
		await writeFile(
			join(fixture.app, 'src/stock-contract.ts'),
			`import type { Context } from '@getstrata/bootstrap/routes';
import { createStockItemFactory } from './db/factories/StockItemFactory.ts';
import { StockItemController } from './http/controllers/StockItemController.ts';

const sku: string = createStockItemFactory().state({ sku: 'blue-001' }).make().sku;

// @ts-expect-error The generated key type must remain a string.
createStockItemFactory().state({ sku: 123 });
const show: (context: Context) => Promise<unknown> = new StockItemController().index;

export { sku, show };
`,
		);
		await run(['run', 'check']);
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
	throwFailures(failures, 'Installed model verification and cleanup failed.');
	passed.push(database);
	console.log(
		`PASS installed CLI/model/factory/module/resource/UUID migration/explicit registration ${database}`,
	);
}

assert.deepEqual(passed, [...databases]);
console.log(
	JSON.stringify({
		installedModelGenerator: true,
		installedResourceGenerator: true,
		dialects: passed,
		scopedModels: true,
		noImplicitMigration: true,
	}),
);
