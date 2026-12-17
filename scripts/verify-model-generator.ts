import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';

assert.ok(
	!process.argv.some((arg) => arg.startsWith('--database')),
	'PostgreSQL is the only database; drop the --database argument.',
);
const databases = ['postgres'] as const;

const passed: string[] = [];

for (const database of databases) {
	const fixture = await createGeneratedSecurityApp('none', [
		'--frontend=react',
		'--auth=headers',
		'--tenancy=none',
		'--cache=array',
		'--queue=sync',
		'--mail=log',
		'--no-scim',
		'--no-metrics',
		'--no-docker',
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
		TENANCY_DRIVER: 'none',
		AUTH_DRIVER: 'headers',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		MAIL_DRIVER: 'log',
		FEATURE_MFA: 'false',
		FEATURE_EMAIL_VERIFICATION: 'false',
		FEATURE_SCIM: 'false',
		FEATURE_METRICS: 'false',
		FEATURE_OAUTH: 'false',
		FEATURE_SAML: 'false',
		FEATURE_BILLING: 'false',
		APP_URL: 'http://localhost:3000',
		CSRF_TARGET_ORIGIN: undefined,
	};

	const failures: unknown[] = [];

	let activeChild: ReturnType<typeof Bun.spawn<'ignore', 'pipe', 'pipe'>> | undefined;

	let terminationTimer: ReturnType<typeof setTimeout> | undefined;

	let interrupted = false;

	const interruption = new Error('Installed model verification interrupted by SIGTERM.');

	function throwFailures(errors: unknown[], message: string): void {
		if (errors.length === 1) {
			throw errors[0];
		}

		if (errors.length > 1) {
			throw new AggregateError(errors, message);
		}
	}

	function checkInterrupted(): void {
		if (interrupted) {
			throw interruption;
		}
	}

	const terminate = () => {
		interrupted = true;
		process.exitCode = 143;

		if (activeChild?.exitCode === null) {
			try {
				activeChild.kill('SIGTERM');
			} catch (error) {
				failures.push(error);
			}
			terminationTimer ??= setTimeout(() => {
				try {
					if (activeChild?.exitCode === null) {
						activeChild.kill('SIGKILL');
					}
				} catch (error) {
					failures.push(error);
				}
			}, 5000);
		}
	};

	process.once('SIGTERM', terminate);
	async function run(args: string[], expected = 0, migration = false): Promise<string> {
		checkInterrupted();
		const child = Bun.spawn([process.execPath, ...args], {
			cwd: fixture.app,
			env: { ...env, MIGRATION_DATABASE_URL: migration ? fixture.migrationUrl : '' },
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 60000,
			killSignal: 'SIGKILL',
		});

		activeChild = child;
		try {
			const results = await Promise.allSettled([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			] as const);

			const errors = results.flatMap((result) =>
				result.status === 'rejected' ? [result.reason] : [],
			);

			const [terminal, out, err] = results;

			const output =
				(out.status === 'fulfilled' ? out.value : '') +
				(err.status === 'fulfilled' ? err.value : '');

			if (terminal.status === 'fulfilled') {
				try {
					assert.equal(terminal.value, expected, `${database}: ${args.join(' ')}\n${output}`);
				} catch (error) {
					errors.push(error);
				}
			}

			if (interrupted) {
				errors.push(interruption);
			}

			throwFailures(errors, 'Installed model child exit/output collection failed.');

			return output;
		} finally {
			if (terminationTimer) {
				clearTimeout(terminationTimer);
			}

			terminationTimer = undefined;
			activeChild = undefined;
		}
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
		assert.deepEqual(await readdir(migrations), initialMigrations);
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
		// The application registers classes; their repositories are derived by the bindings.
		const modelDeclaration = 'export const modelDefinitions = Object.freeze([';

		assert.equal(registerBefore.split(modelDeclaration).length, 2);
		await writeFile(
			registerPath,
			`import { NativeLead } from './Native/Lead.ts';\nimport { Counter } from './Counter.ts';\nimport { Contact } from './Contact.ts';\nimport { StockItem } from './StockItem.ts';\n` +
				registerBefore.replace(
					modelDeclaration,
					`${modelDeclaration}NativeLead, Counter, Contact, StockItem, `,
				),
		);
		await run([cli, 'make:view', 'contacts/show']);
		await run([cli, 'make:migration', 'create_native_records']);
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
  up: (db) => Schema.run(db, "pgsql", (schema) => {
    schema.create("native_records", (table) => { table.uuid("id").primary(); });
    schema.create("counters", (table) => { table.id(); });
    schema.create("workflow_contacts", (table) => { table.uuid("id").primary(); table.string("name"); });
  }),
  down: (db) => Schema.run(db, "pgsql", (schema) => {
    schema.drop("workflow_contacts"); schema.drop("counters"); schema.drop("native_records");
  }),
};
export default migration;
`,
		);
		await run([cli, 'migrate'], 0, true);
		await writeFile(
			join(fixture.app, 'model-contract.ts'),
			`import assert from 'node:assert/strict';
import type {Application} from '@getstrata/core/contracts/application';
import {PersistenceError} from '@getstrata/core/database/errors';
import {bootstrapApp} from './src/bootstrap/createApp.ts';
import {NativeLead} from './src/models/Native/Lead.ts';
import {createNativeLeadFactory} from './src/db/factories/Native/LeadFactory.ts';
import {Counter} from './src/models/Counter.ts';
import {StockItem} from './src/models/StockItem.ts';
import {createStockItemFactory} from './src/db/factories/StockItemFactory.ts';
import {StockItemSeeder} from './src/db/seeders/StockItemSeeder.ts';
import {StockItemController} from './src/http/controllers/StockItemController.ts';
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
 const id=crypto.randomUUID();
 // Both generated Product models are compiled, without requesting unregistered definitions.
 assert.equal(Product.name,'Product');
 assert.equal(createProductFactory(()=>({id:23})).make().id,23);
 await app.invoke(envelope,async({database})=>{
  const leads=database.model(NativeLead);const repository=leads.repository();
  assert.strictEqual(leads,database.model(NativeLead));
  assert.strictEqual(repository,database.repository(leads.definition.repository));
  assert.strictEqual(leads.repository(),repository);
  assert.equal(repository.getTable().name,'native_records');
  const leadFactory=createNativeLeadFactory(()=>({id}),async values=>(await leads.create(values)).toObject());
  assert.equal((await leadFactory.create()).id,id);
  assert.equal((await leads.find(id))?.toObject().id,id);
 });
 // Expected native duplicate failure ends its invocation; unrelated workflow gets a new one.
 await assert.rejects(()=>app.invoke(envelope,({database})=>database.model(NativeLead).create({id})),nativeDuplicate);
 await app.invoke(envelope,async({database})=>{
  await StockItemSeeder(database);
  const items=database.model(StockItem);
  const stock=createStockItemFactory(()=>({sku:'blue-001'}),async values=>(await items.create(values)).toObject());
  const item=await stock.create();
  assert.equal((await items.find(item.sku))?.toObject().sku,'blue-001');
  assert.equal(new StockItemController().edit().status,501);
  const counters=database.model(Counter);const repository=counters.repository();
  assert.strictEqual(counters.repository(),repository);assert.equal(repository.getTable().name,'counters');
  await repository.create({id:17});assert.equal((await counters.find(17))?.toObject().id,17);
  // The id-only repository requires column values; native default insertion proves generated IDs.
  await database.execute({text:'INSERT INTO counters DEFAULT VALUES',params:[]});
  const numericRows=await repository.findAll();assert.equal(numericRows.length,2);
  const generated=numericRows.find(row=>row.id!==17);assert.ok(generated);
  assert.ok(Number.isSafeInteger(generated.id)&&generated.id>0);
  const assigned=await counters.find(generated.id);assert.ok(assigned);
  assigned.fill({id:9999});assert.equal(assigned.toObject().id,generated.id);
  assert.equal(await counters.find(9999),null);
  const contacts=database.model(Contact);
  const contactFactory=createContactFactory(()=>({id:crypto.randomUUID(),name:'Příliš žluťoučký'}),async values=>(await contacts.create(values)).toObject());
  const made=await contactFactory.create();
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
console.log(JSON.stringify({installedModel:true,explicitRegistration:true,selectedRepository:true,uuidWrite:true,modelFactoryModuleMigrationViewWorkflow:true}));
`,
		);
		assert.match(await run(['model-contract.ts']), /"explicitRegistration":true/);
		// GENERATORS.md: a seeder that writes an application model runs from the demo seed.
		await run([cli, 'make:seeder', 'Catalog']);
		await writeFile(
			join(fixture.app, 'src/db/seeders/CatalogSeeder.ts'),
			`import type { DatabaseSession, TransactionSession } from "@getstrata/core/database/session";
import { StockItem } from "../../models/StockItem.ts";

export async function CatalogSeeder(selected: DatabaseSession | TransactionSession): Promise<void> {
  const items = selected.model(StockItem);
  if ((await items.find("seeded-001")) === null) await items.create({ sku: "seeded-001" });
}
`,
		);
		const migratePath = join(fixture.app, 'src/db/migrate.ts');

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
		assert.match(await run(['run', 'db:seed:demo']), /Demo database seeded\./);
		await writeFile(
			join(fixture.app, 'seed-contract.ts'),
			`import assert from 'node:assert/strict';
import {bootstrapApp} from './src/bootstrap/createApp.ts';
import {StockItem} from './src/models/StockItem.ts';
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
			join(fixture.app, 'src/stock-contract.ts'),
			`import {createStockItemFactory} from './db/factories/StockItemFactory.ts';
import { StockItemController } from './http/controllers/StockItemController.ts';

const sku: string = createStockItemFactory(() => ({ sku: 'blue-001' })).make().sku;

// @ts-expect-error The generated key type must remain a string.
createStockItemFactory(() => ({ sku: 123 }));
const edit: () => Response = new StockItemController().edit;

export { sku, edit };
`,
		);
		await run(['run', 'check']);
		checkInterrupted();
	} catch (error) {
		failures.push(error);
	} finally {
		try {
			await fixture.close();
		} catch (error) {
			failures.push(error);
		}

		if (interrupted) {
			failures.push(interruption);
		}

		process.removeListener('SIGTERM', terminate);
	}
	throwFailures(failures, 'Installed model verification and cleanup failed.');
	passed.push(database);
	console.log(
		`PASS installed CLI/model/factory/module/UUID migration/explicit registration ${database}`,
	);
}

assert.deepEqual(passed, [...databases]);
console.log(
	JSON.stringify({
		installedModelGenerator: true,
		dialects: passed,
		derivedRepositories: true,
		noImplicitMigration: true,
	}),
);
