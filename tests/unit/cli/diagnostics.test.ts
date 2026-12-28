import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { doctor, queueMonitor } from '#cli/commands/diagnostics';
import { defineModel, field } from '#core/database/modelAuthoring';

import { commandInput, runInEnvironment } from '../../helpers/commandLine';
import { writeFakeApplication } from '../../helpers/fakeApplication';
import { startFakeRedisServer } from '../../helpers/fakeRedisServer';

import { captureConsole } from './helpers';

const fixture = `
export const state={boots:0, disposed:0, query:undefined};
export async function inspectRoutes(env) {
if(env.invalid) throw new Error('No route to postgres://app:confidential@db/shop.');
return {inventory:[{method:'GET',path:'/admin',record:{surface:'api',audience:'member',auth:'required',csrf:true,tokens:'refuse',passwordConfirm:false,admin:true,signed:false,credentials:{sessionCookies:['confidential']}}},{method:'POST',path:'/help'}],
details:env.missing?undefined:{config:{production:true,mail:'smtp'},models:[{name:'Product',table:'products',primaryKey:'id',columns:['id']}],policies:['catalog'],events:['stock.listener']}};
}
export const migrations={migrate(){},rollback(){},fresh(){},status:async env=>{if(env.noHistory)throw new Error('confidential');return [{status:env.invalidServices?'pending':'up'}]}};
export async function boot({environment:env,mode,migrate}){
if(mode!=='command'||migrate!==false)throw new Error('unexpected boot');
state.boots++;
const invalid=env.invalidServices;
if(env.bootFails==='settings')throw new Error('Missing required settings: APP_URL.');
if(env.bootFails)throw env.bootFails==='database'?Object.assign(new Error('Failed to connect confidential'),{code:'ERR_POSTGRES_CONNECTION_REFUSED'}):env.bootFails==='operations'?Object.assign(new Error('Operations database validation failed: the login cannot read public.workspaces.'),{code:'STRATA_BOOT_REFUSAL'}):new Error('No route to postgres://app:confidential@db/shop.');
const broken=env.broken??{};
const container={resolve(){return {
check:async()=>({ready:true,checks:{database:broken.database?'error':'ok',redis:broken.redis?'error':'skipped'}}),
schemaReport:async()=>{if(broken.schema==='throws')throw new TypeError('confidential');if(!broken.schema)return{ok:true};
if(broken.schema==='reason')return{ok:false,reason:'The health check of defineApplication returned false.'};
return{ok:false,error:broken.schema==='denied'?Object.assign(new Error('permission denied for table workspaces'),{code:'ERR_POSTGRES_SERVER_ERROR',errno:'42501'}):new Error('confidential')}},
exists:async()=>{if(invalid)throw new Error('confidential');return false},
get redisUrl(){return broken.redis==='refused'?'redis://127.0.0.1:1':env.redisUrl??'redis://example.test'}
}}};
const invoke=async(_,fn)=>fn({database:{execute:async query=>{
state.query=query;
if(query.text==='SELECT 1'){if(broken.database==='refused')throw Object.assign(new Error('Failed to connect'),{code:'ERR_POSTGRES_CONNECTION_REFUSED'});return []}
if(broken.models==='query'&&query.text.includes('AS unreadable'))throw new Error('confidential');
if(broken.models==='refused'&&query.text.includes('AS unreadable'))throw Object.assign(new Error('permission denied for table pg_class'),{code:'ERR_POSTGRES_SERVER_ERROR',errno:'42501'});
if(query.text.includes('AS unreadable'))return [{role:'app_runtime',schema:broken.models!=='schema',unreadable:broken.models?[...(broken.models==='absent'?[]:[{table:'products',absent:false}]),{table:'absent',absent:true}]:null}];
if(query.text.includes('AS need')){if(broken.rights==='query')throw new Error('confidential');return broken.rights==='grant'?[{role:'app_operations',table:'scheduled_run',privileges:'SELECT, INSERT'},{role:'app_operations',table:'sessions',privileges:'DELETE'}]:[]}
if(query.text.includes('failed_job')){if(broken.failedJobs==='query')throw new Error('confidential');return [{role:'app_operations',missing:broken.failedJobs==='grant'?['SELECT','INSERT']:null,sequence:broken.failedJobs==='grant'}]}
const wanted=query.params[0];return wanted===null||wanted.includes('products')?[{name:'products',readable:true,columns:wanted?[{name:'id',type:'integer',nullable:false,base:'integer',enumerated:false}]:null,indexes:wanted?['products_pkey']:null}]:[];
}}});
return {models:env.models??[],operations:env.rls?invoke:undefined,application:{run:fn=>fn(container),async stop(){state.disposed++;if(broken.dispose)throw new TypeError('confidential');return{successful:true,snapshot:{errors:[]}}}},queueServices:{countForMetrics:async()=>{if(broken.failedJobs==='grant')throw Object.assign(new Error('permission denied for table failed_job'),{code:'ERR_POSTGRES_SERVER_ERROR',errno:'42501'});if(invalid)throw new Error('confidential');return 2}},
queueCapabilities:{driver:env.redis?'redis':'sync'},config:{appKeyPrefix:'inventory'},
maintenanceRights:()=>[{table:'scheduled_run',privileges:['SELECT','INSERT']},{table:'sessions',privileges:['DELETE']}],
invoke,
context:{container}};
}
`;

async function application() {
	const root = await mkdtemp(join(tmpdir(), 'diagnostics-'));

	const application = join(root, 'app.ts');

	await writeFile(application, fixture);
	const { state } = await import(application);

	const project = { root, application: await writeFakeApplication(root, 'app.ts') };

	const run = (name: string, args: string[] = [], env = {}) =>
		runInEnvironment(project, name, args, env);

	const capture = captureConsole();

	const previous = process.exitCode;

	return {
		project,
		run,
		state,
		logs: capture.logs,
		async [Symbol.asyncDispose]() {
			capture.restore();
			process.exitCode = previous ?? 0;
			await rm(root, { force: true, recursive: true });
		},
	};
}

test('inspection uses offline registration data, filters routes and does not print credentials', async () => {
	await using app = await application();

	const { run, state, logs } = app;

	await run('about');
	await run('config:show');
	await run('event:list', ['--json']);
	await run('policy:list', ['--json']);
	await run('route:list', ['--path=admin', '--json']);
	expect(logs.map((line) => JSON.parse(line))).toMatchObject([
		{ bun: Bun.version, models: 1, policies: 1, routes: 2 },
		{ mail: 'smtp' },
		['stock.listener'],
		['catalog'],
		[
			{
				path: '/admin',
				method: 'GET',
				middleware: ['global', 'api', 'csrf', 'token:denied', 'authenticated', 'admin'],
			},
		],
	]);
	expect(logs.join('')).not.toContain('confidential');
	await run('route:list');
	await run('route:list', ['--path', 'absent']);
	await run('event:list');
	await run('policy:list');
	expect(logs.slice(-4)).toEqual([
		[
			'  method  path    name  action  access',
			'  GET     /admin  -     -       administrators',
			'  POST    /help   -     -       public',
		].join('\n'),
		'No routes registered.',
		'  listener\n  stock.listener',
		'  resource\n  catalog',
	]);
	await expect(run('route:show', ['absent'])).rejects.toThrow('route:list shows both');
	await expect(run('route:show')).rejects.toThrow('route:show requires <route>.');
	await expect(run('about', [], { missing: true })).rejects.toThrow('configuration');
	// A boot failure says what is wrong; the caller that prints it redacts it.
	await expect(run('config:show', [], { invalid: true })).rejects.toThrow('No route to');
	expect(state.boots).toBe(0);
});

test('database commands parameterize catalog queries under the runtime role and always dispose', async () => {
	await using app = await application();

	const { run, state, logs } = app;

	await run('db:show', ['--json']);
	expect(state.query.params).toEqual([null]);
	await run('db:table', ['products', '--json']);
	await expect(run('db:table')).rejects.toThrow('requires <table>');
	expect(logs.map((line) => JSON.parse(line))).toMatchObject([
		{ schema: 'public', tables: [{ name: 'products' }] },
		{ name: 'products', columns: [{ name: 'id', type: 'integer', nullable: false }] },
	]);
	const input = "private' OR true";

	await expect(run('db:table', [input])).rejects.toThrow('readable public table');
	expect(state.query.params).toEqual([[input]]);
	expect(state.query.text).not.toContain(input);
	expect(state.query.text).toContain('has_table_privilege');
	expect(state.disposed).toBe(3);
	await run('db:table', ['products']);
	expect(logs.at(-1)).toContain('table               products\n  row-level security  off');
	expect(logs.at(-1)).toContain('column  type     nullable\n  id      integer  no');
	expect(logs.at(-1)).toContain('index\n  products_pkey');
	await run('db:show');
	expect(logs.at(-1)).toBe('  table     row-level security\n  products  off');
});

/** The `--json` report of the last doctor run. */
function report(logs: string[]) {
	const value: {
		ready: boolean;
		checks: {
			name: string;
			status: string;
			readiness: boolean;
			reason?: string;
			fix?: string;
		}[];
		queue: { failed: number | null };
	} = JSON.parse(logs.at(-1) ?? '');

	return value;
}

const problems = (logs: string[]) => report(logs).checks.filter(({ status }) => status !== 'ok');

test('doctor reports every check ok, or why it is not, without messages or credentials', async () => {
	await using app = await application();

	const { run, state, logs } = app;

	await run('doctor', ['--json']);
	expect(report(logs).ready).toBe(true);
	expect(report(logs).checks.map(({ name }) => name)).toEqual([
		'database',
		'schema',
		'migrations',
		'models',
		'model-drift',
		'table-rights',
		'storage',
		'commands',
		'failed-jobs',
	]);
	await run('doctor');
	expect(logs.at(-1)).toStartWith('Ready: ');
	expect(logs.at(-1)).toContain('ok      database');

	await run('doctor', ['--json'], { invalidServices: true });
	expect(process.exitCode).not.toBe(1);
	expect(problems(logs)).toMatchObject([
		{
			name: 'migrations',
			status: 'warning',
			reason: '1 migration(s) are pending or missing.',
		},
		{
			name: 'storage',
			status: 'warning',
			reason: 'The storage driver refused a read probe (Error).',
		},
		{
			name: 'failed-jobs',
			status: 'warning',
			reason: 'Recorded failures could not be counted (Error)',
		},
	]);
	expect(report(logs).ready).toBe(true);
	expect(report(logs).queue.failed).toBeNull();
	await run('doctor', ['--json'], { noHistory: true, rls: true });
	expect(problems(logs)).toMatchObject([
		{
			name: 'migrations',
			status: 'warning',
			reason: 'The migration history could not be read (Error)',
		},
	]);
	expect(logs.join('')).not.toContain('confidential');
	expect(state.disposed).toBe(4);
});

test('doctor names the reason of each failing probe', async () => {
	await using app = await application();

	const { run, logs } = app;

	await run('doctor', ['--json'], {
		broken: { database: 'refused', redis: 'refused', schema: 'reason', models: true },
	});
	expect(problems(logs)).toMatchObject([
		{ name: 'database', reason: 'Cannot connect to PostgreSQL.' },
		{ name: 'redis', reason: 'Cannot connect to Redis.' },
		{ name: 'schema', reason: 'The health check of defineApplication returned false.' },
		{
			name: 'models',
			reason:
				'login "app_runtime" lacks SELECT on public.products; table public.absent does not exist.',
		},
	]);
	await run('doctor', ['--json'], {
		broken: { database: true, schema: 'denied', models: 'schema' },
	});
	expect(problems(logs)).toMatchObject([
		{ name: 'database', reason: 'The database probe timed out.' },
		{ name: 'schema', reason: expect.stringContaining('permission denied for table workspaces') },
		{ name: 'models', reason: expect.stringContaining('lacks USAGE on schema public') },
	]);
	await run('doctor', ['--json'], { broken: { schema: true, failedJobs: 'query' } });
	expect(problems(logs)).toMatchObject([
		{ name: 'schema', reason: 'The schema readiness check failed (Error)' },
		{ name: 'failed-jobs', status: 'warning' },
	]);

	// The probe answers here although the health check failed: it timed out there.
	const redis = startFakeRedisServer('8.12.0');

	try {
		await run('doctor', ['--json'], {
			redisUrl: redis.url,
			broken: { redis: true, models: 'query' },
		});
	} finally {
		redis.stop();
	}

	expect(problems(logs)).toMatchObject([
		{ name: 'redis', reason: 'The Redis probe timed out.' },
		{ name: 'models', status: 'warning', reason: 'Model tables could not be checked (Error)' },
	]);

	await run('doctor', ['--json'], { broken: { models: 'refused' } });
	expect(problems(logs)).toMatchObject([{ name: 'models', status: 'failed', readiness: false }]);
	await run('doctor', ['--json'], { broken: { models: 'absent' } });
	expect(problems(logs)).toMatchObject([
		{ name: 'models', status: 'warning', reason: 'table public.absent does not exist.' },
	]);
});

test('doctor warns, and stays ready, for the optional failed-job grants', async () => {
	await using app = await application();

	const { run, logs } = app;

	await run('doctor', ['--json'], { rls: true, broken: { failedJobs: 'grant' } });
	expect(process.exitCode).not.toBe(1);
	expect(report(logs).ready).toBe(true);
	expect(problems(logs)).toMatchObject([
		{
			name: 'failed-jobs',
			status: 'warning',
			reason: expect.stringContaining(
				'"app_operations" lacks SELECT, INSERT on public.failed_job and USAGE on public.failed_job_id_seq',
			),
		},
	]);
	await run('doctor', [], { broken: { failedJobs: 'grant', schema: 'reason' } });
	const human = logs.at(-1) ?? '';

	expect(human).toStartWith('Not ready: ');
	expect(human.indexOf('failed  schema')).toBeLessThan(human.indexOf('warning failed-jobs'));
	expect(human.indexOf('warning failed-jobs')).toBeLessThan(human.indexOf('ok      database'));
	expect(human).toContain('\n        fix: ');
});

test('doctor warns, and stays ready, when the login of the schedule lacks table rights', async () => {
	await using app = await application();

	const { run, logs } = app;

	await run('doctor', ['--json'], { rls: true, broken: { rights: 'grant' } });
	expect(report(logs).ready).toBe(true);
	expect(problems(logs)).toMatchObject([
		{
			name: 'table-rights',
			status: 'warning',
			reason: expect.stringContaining(
				'"app_operations" lacks SELECT, INSERT on public.scheduled_run; DELETE on public.sessions',
			),
		},
	]);
	await run('doctor', ['--json'], { broken: { rights: 'query' } });
	expect(problems(logs)).toMatchObject([
		{ name: 'table-rights', status: 'warning', reason: 'Table rights could not be read (Error)' },
	]);
});

test('doctor reports a queue it cannot read and a boot that fails', async () => {
	await using app = await application();

	const { project, logs, run } = app;

	await doctor(project, commandInput('doctor', ['--json'], { redis: 'on' }), async () => {
		throw Object.assign(new Error('confidential'), { code: 'ERR_REDIS_CONNECTION_CLOSED' });
	});
	expect(problems(logs)).toMatchObject([
		{ name: 'queue', status: 'warning', reason: 'Cannot connect to Redis.' },
	]);
	await doctor(project, commandInput('doctor', ['--json'], { redis: 'on' }), async () => ({
		transport: 'streams',
		priorities: [
			{
				priority: 'high',
				unfinished: 3,
				ready: 3,
				inflight: 0,
				inflightCapped: false,
				retryDue: 0,
				retryWaiting: 0,
				retryActionableLatenessSeconds: 0,
				quarantined: 0,
				oldestStreamEntryAgeSeconds: null,
			},
		],
	}));
	expect(report(logs)).toMatchObject({ ready: true, queue: { failed: 2, unfinished: 3 } });

	for (const [bootFails, reason] of [
		['database', 'Cannot connect to PostgreSQL.'],
		[
			'operations',
			'Operations database validation failed: the login cannot read public.workspaces.',
		],
		['other', 'No route to postgres://app:[redacted]@db/shop.'],
	] as const) {
		await run('doctor', ['--json'], { bootFails });
		expect(report(logs).checks).toMatchObject([{ name: 'boot', status: 'failed', reason }]);
		expect(process.exitCode).toBe(1);
	}

	expect(logs.join('')).not.toContain('confidential');
});

test('queue:monitor reads bounded stream state under application keys and applies unfinished threshold', async () => {
	await using app = await application();

	const { project, logs, run, state } = app;

	await run('queue:monitor');
	expect(logs.at(-1)).toContain('"unfinished": 0');
	await expect(run('queue:monitor', ['--max=-1'])).rejects.toThrow('integer');
	await queueMonitor(
		project,
		commandInput('queue:monitor', ['--max=4'], { redis: 'on' }),
		async (url, options) => {
			expect(url).toBe('redis://example.test');
			expect(options?.queueKeys?.[0]).toBe('inventory:queue:high');

			return {
				transport: 'streams',
				priorities: [
					{
						priority: 'high',
						unfinished: 5,
						ready: 2,
						inflight: 1,
						inflightCapped: false,
						retryDue: 1,
						retryWaiting: 1,
						retryActionableLatenessSeconds: 0,
						quarantined: 0,
						oldestStreamEntryAgeSeconds: null,
					},
				],
			};
		},
	);
	expect(logs.at(-1)).toContain('"unfinished": 5');
	expect(logs.join('')).not.toContain('example.test');
	expect(state.disposed).toBe(2);
	expect(process.exitCode).toBe(1);
});

test('a boot refusal keeps its own wording', async () => {
	await using app = await application();

	await expect(app.run('queue:monitor', [], { bootFails: 'operations' })).rejects.toThrow(
		'Operations database validation failed',
	);
	await expect(app.run('queue:monitor', [], { bootFails: 'other' })).rejects.toThrow('No route to');
});

test('doctor reports what stops it around the checks under its own name', async () => {
	await using app = await application();

	const { run, logs, state } = app;

	await run('doctor', ['--json'], { broken: { schema: 'throws' } });
	expect(report(logs).checks).toMatchObject([
		{ name: 'doctor', status: 'failed', reason: 'The checks did not complete (TypeError).' },
	]);
	expect(state.disposed).toBe(1);

	await run('doctor', ['--json'], { broken: { dispose: true } });
	expect(report(logs).ready).toBe(true);
	expect(problems(logs)).toMatchObject([
		{
			name: 'shutdown',
			status: 'warning',
			reason: 'The application did not shut down cleanly (TypeError).',
		},
	]);

	await run('doctor', ['--json'], { invalid: true });
	expect(report(logs)).toMatchObject({
		ready: false,
		checks: [{ name: 'boot', reason: 'No route to postgres://app:[redacted]@db/shop.' }],
	});
	await run('doctor', [], { invalid: true });
	expect(logs.at(-1)).toStartWith('Not ready: ');
	expect(logs.join('')).not.toContain('confidential');
});

test('doctor warns, and stays ready, when a model and its table disagree', async () => {
	await using app = await application();

	const { run, logs } = app;

	class Product extends defineModel({
		table: 'products',
		fields: { id: field.number(), ghost: field.string() },
	}) {}

	await run('doctor', ['--json'], { models: [Product] });
	expect(report(logs).ready).toBe(true);
	expect(problems(logs)).toContainEqual(
		expect.objectContaining({
			name: 'model-drift',
			status: 'warning',
			reason: 'Product: field ghost has no column in products; run bun strata model:sync Product.',
		}),
	);

	// A model that cannot be read is a warning too, never a failed run.
	await run('doctor', ['--json'], { models: [null] });
	expect(problems(logs)).toContainEqual(
		expect.objectContaining({
			name: 'model-drift',
			reason: 'Models could not be compared with their tables.',
		}),
	);
});

test('doctor reports a command file that does not load', async () => {
	await using app = await application();

	const { project, run, logs } = app;

	await mkdir(join(project.root, 'src/commands'), { recursive: true });
	await writeFile(join(project.root, 'src/commands/broken.ts'), 'export default { name: 1 };');
	await run('doctor', ['--json']);
	expect(report(logs).checks).toContainEqual(
		expect.objectContaining({
			name: 'commands',
			status: 'failed',
			reason: expect.stringContaining('src/commands/broken.ts'),
		}),
	);
});

test('doctor points at secrets:check for a boot that lacks settings', async () => {
	await using app = await application();

	await app.run('doctor', ['--json'], { bootFails: 'settings' });

	expect(report(app.logs).checks).toMatchObject([
		{ name: 'boot', fix: 'Set what it names, then run `bun strata secrets:check`.' },
	]);
});

test('doctor validates the command files that load', async () => {
	await using app = await application();

	const { project, run, logs } = app;

	await mkdir(join(project.root, 'src/commands'), { recursive: true });
	await writeFile(
		join(project.root, 'src/commands/sync.ts'),
		'export default { name: "report:sync", description: "Sync.", examples: [" "], run() {} };',
	);
	await run('doctor', ['--json']);
	expect(report(logs).checks).toContainEqual(
		expect.objectContaining({
			name: 'commands',
			status: 'failed',
			reason: expect.stringContaining('Examples are nonempty command lines.'),
		}),
	);
});
