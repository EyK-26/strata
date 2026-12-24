/** Later-batch generated billing rollback/reapply against owned SQL and public ORM/Schema APIs. */
import assert from 'node:assert/strict';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createChildSupervisor, throwFailures } from '../tests/helpers/childSupervisor';
import { encryptionKeyring } from '../tests/helpers/encryptionKeyring';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';

import { applicationSpecifier } from './generated-app.ts';

const tenancy = process.argv.find((arg) => arg.startsWith('--tenancy='))?.slice(10);

const webhooks = process.argv.includes('--webhooks');

assert.ok(tenancy === 'none' || tenancy === 'rls');
const publishedVersion = process.argv.find((arg) => arg.startsWith('--published='))?.slice(12);

const fixture = await createGeneratedSecurityApp(
	tenancy,
	[
		'--frontend=api',
		'--auth=cookie',
		`--tenancy=${tenancy}`,
		'--billing',
		webhooks ? '--webhooks' : '--no-webhooks',
		'--cache=array',
		'--queue=sync',
		'--mail=log',
		'--no-docker',
		'--no-scim',
		'--no-metrics',
	],
	{ publishedVersion, assurance: false },
);

const env = {
	...Object.fromEntries(
		Object.entries(process.env).filter(([key]) =>
			['PATH', 'HOME', 'TMPDIR', 'USER', 'SHELL'].includes(key),
		),
	),
	APP_ENV: 'local',
	KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
	FEATURE_FIELD_ENCRYPTION: 'false',
	DATABASE_URL: fixture.runtimeUrl,
	APP_DATABASE_URL: fixture.runtimeUrl,
	OPERATIONS_DATABASE_URL: fixture.operationsUrl ?? '',
	SESSION_SECRET: crypto.randomUUID() + crypto.randomUUID(),
	TENANCY_DRIVER: tenancy,
	OTEL_SDK_DISABLED: 'true',
};

const cli = join(fixture.app, 'node_modules/@getstrata/cli/cli.ts');

const failures: unknown[] = [];

const supervisor = createChildSupervisor({
	interruption: 'Command data verification interrupted by SIGTERM.',
	failures,
	killAfterMs: 5000,
});

function run(args: string[], options: { input?: string; admin?: boolean; mode?: string } = {}) {
	return supervisor.run([process.execPath, ...args], {
		cwd: fixture.app,
		env: {
			...env,
			// An empty runtime migration URL also prevents generated development preload fallback.
			MIGRATION_DATABASE_URL: options.admin ? fixture.migrationUrl : '',
			...(options.mode ? { APP_ENV: options.mode } : {}),
		},
		input: options.input,
		failure: 'Command data child exit/output collection failed.',
	});
}

async function successful(args: string[], options: Parameters<typeof run>[1] = {}) {
	const result = await run(args, options);

	assert.equal(result.code, 0, result.output);

	return result.output;
}

const probe = `import assert from 'node:assert/strict';
import type {Application} from '@getstrata/core/contracts/application';
import {defineTable} from '@getstrata/core/database/table';
import {PersistenceError} from '@getstrata/core/database/errors';
import {compileRouteMap,getRouteInventory} from '@getstrata/bootstrap/routePlan';
import {bootstrapApp} from '${applicationSpecifier()}';
assert.equal(process.env.MIGRATION_DATABASE_URL??'','');
const subscriptions=defineTable<{id:number;plan:string;status:string},'id'>({name:'subscription',primaryKey:'id',columns:['id','plan','status']});
const events=defineTable<{id:string;event_type:string},'id'>({name:'stripe_webhook_event',primaryKey:'id',columns:['id','event_type']});
const tenants=defineTable<{id:number;slug:string;unrelated_marker:string},'id'>({name:'tenant',primaryKey:'id',columns:['id','slug','unrelated_marker']});
const envelope={kind:'command' as const,actor:{kind:'system' as const,policy:'fixture.billing-schema-inventory'}};
function missingTable(error:unknown,table:string):boolean{
 if(error instanceof PersistenceError)return error.code==='DATABASE_OPERATION_FAILED'&&missingTable(error.cause,table);
 if(error instanceof AggregateError)return error.errors.length>0&&error.errors.every(cause=>missingTable(cause,table));
 if(!(error instanceof Error))return false;
 const code=Reflect.get(error,'code'),errno=Reflect.get(error,'errno');
 return (errno==='42P01'||code==='42P01')&&error.message.includes('relation "'+table+'" does not exist');
}
let owner:Application|undefined;const errors:unknown[]=[];
try{
 const app=await bootstrapApp({migrate:false,mode:'command',onConstructed:application=>{owner=application;return undefined;}});
 if(process.argv[2]==='present'){
  const hooks=getRouteInventory(compileRouteMap(app.routes)).filter(r=>r.path.startsWith('/api/v1/webhooks')&&!r.implicitHead);
  assert.deepEqual(hooks.map(r=>r.method+' '+r.path).sort(),${webhooks} ? [
   'DELETE /api/v1/webhooks/:id','GET /api/v1/webhooks','GET /api/v1/webhooks/:id/deliveries',
   'POST /api/v1/webhooks','POST /api/v1/webhooks/:id/test',
  ] : []);
  for(const hook of hooks){
   assert.ok(hook.middleware.includes('authenticated'));
   assert.ok(hook.middleware.includes('${tenancy === 'rls' ? 'ability:workspace:manage' : 'admin'}'));
   assert.ok(hook.openApi?.summary);
   if(hook.path.includes(':id'))assert.ok(hook.openApi.parameters?.some(p=>p.in==='path'&&p.name==='id'&&p.required));
  }
 }
 const [mainRole]=await app.invoke({kind:'command',actor:{kind:'system',policy:'fixture.main-role'}},({database})=>database.execute<{rolsuper:boolean;rolbypassrls:boolean}>({text:'SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',params:[]}));
 assert.deepEqual(mainRole,{rolsuper:false,rolbypassrls:false});
 const invoke=${tenancy === 'rls' ? 'app.operations' : 'app.invoke'};assert.ok(invoke,'A separately validated operations invocation is required for RLS command inventory.');
 ${tenancy === 'rls' ? `const [operationsRole]=await invoke({kind:'command',actor:{kind:'system',policy:'fixture.operations-role'}},({database})=>database.execute<{rolsuper:boolean;rolbypassrls:boolean}>({text:'SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',params:[]}));assert.deepEqual(operationsRole,{rolsuper:false,rolbypassrls:true});` : ''}
 if(process.argv[2]==='prepare')await invoke(envelope,async({database})=>{
  const row=await database.table(tenants).updateByIdOrThrow(1,{unrelated_marker:'preserve-me'});assert.deepEqual(row,{id:1,slug:'default',unrelated_marker:'preserve-me'});
 });
 else if(process.argv[2]==='present')await invoke(envelope,async({database})=>{
  assert.equal(await database.table(subscriptions).count(),0);assert.equal(await database.table(events).count(),0);
 });
 else if(process.argv[2]==='absent'){
  // Each expected failed query owns a separate invocation, with a native table-absence witness.
  await assert.rejects(()=>invoke(envelope,({database})=>database.table(subscriptions).count()),error=>missingTable(error,'subscription'));
  await assert.rejects(()=>invoke(envelope,({database})=>database.table(events).count()),error=>missingTable(error,'stripe_webhook_event'));
 }else assert.equal(process.argv[2],'controls');
 // Successful work after the failed invocations must still read the unrelated row and column.
 ${tenancy === 'none' ? '' : "await invoke(envelope,async({database})=>{assert.deepEqual(await database.table(tenants).findById(1),{id:1,slug:'default',unrelated_marker:'preserve-me'});});"}
}catch(error){errors.push(error);}
if(owner)try{const stopped=await owner.stop({reason:'Billing schema probe complete'});if(!stopped.successful)throw new Error('Billing data owner did not stop cleanly',{cause:stopped});}catch(error){errors.push(error);}
if(errors.length===1)throw errors[0];if(errors.length>1)throw new AggregateError(errors,'Billing schema probe and cleanup failed.');
`;

async function controls() {
	await successful(['billing-data-probe.ts', 'controls']);
}

try {
	await writeFile(
		join(fixture.app, '.env'),
		(await readFile(join(fixture.app, '.env.example'), 'utf8')).replace(
			/^MIGRATION_DATABASE_URL=.*$/gm,
			'MIGRATION_DATABASE_URL=',
		),
	);
	await writeFile(join(fixture.app, 'billing-data-probe.ts'), probe);
	const file = `${webhooks ? '0005' : '0004'}_billing_schema.ts`,
		migration = join(fixture.app, 'src/db/migrations', file),
		held = join(fixture.app, 'pending-billing.ts');

	await rename(migration, held);
	await successful([cli, 'migrate'], { admin: true });

	if (tenancy !== 'none') {
		await successful(
			[
				'-e',
				`import {Schema} from '@getstrata/core/database/schema';import {migrations} from '${applicationSpecifier()}';await migrations.withDatabase({...process.env},db=>Schema.run(db,schema=>schema.table('tenant',table=>{table.text('unrelated_marker').nullable();})));`,
			],
			{ admin: true },
		);
		await successful(['billing-data-probe.ts', 'prepare']);
	}

	await rename(held, migration);
	await successful([cli, 'migrate'], { admin: true });
	await controls();
	await successful(['billing-data-probe.ts', 'present']);
	const rolledBack = await successful([cli, 'migrate:rollback'], { admin: true });

	assert.ok(rolledBack.includes(file.replace(/\.ts$/, '')));
	await controls();
	await successful(['billing-data-probe.ts', 'absent']);
	await successful([cli, 'migrate'], { admin: true });
	await controls();
	await successful(['billing-data-probe.ts', 'present']);
	await successful([cli, 'migrate'], { admin: true });
	const rolledBackAgain = await successful([cli, 'migrate:rollback'], { admin: true });

	assert.ok(rolledBackAgain.includes(file.replace(/\.ts$/, '')));
	await controls();
	await successful(['billing-data-probe.ts', 'absent']);
	await successful([cli, 'migrate'], { admin: true });
	await controls();
	await successful(['billing-data-probe.ts', 'present']);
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
throwFailures(failures, 'Billing rollback verification and cleanup failed.');
console.log(
	`PASS postgres/${tenancy}/webhooks=${webhooks}: two later-batch billing rollback/reapply cycles preserve unrelated tenant schema and data`,
);
