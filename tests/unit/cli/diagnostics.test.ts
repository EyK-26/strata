import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	type Diagnostic,
	runDiagnostic,
} from '../../../packages/strata-cli/src/commands/diagnostics';
import { runTool } from '../../../packages/strata-cli/src/commands/tools';

import { captureConsole } from './helpers';

const fixture = `
export const state={boots:0, disposed:0, query:undefined};
export async function inspectRoutes(env) {
if(env.invalid) throw new Error('confidential');
return {inventory:[{method:'GET',path:'/admin',middleware:['auth'],credentials:{sessionCookies:['confidential']}},{method:'POST',path:'/help',middleware:[]}],
details:env.missing?undefined:{config:{production:true,mail:'smtp'},models:[{name:'Product',table:'products',primaryKey:'id',columns:['id']}],policies:['catalog'],events:['stock.listener']}};
}
export const migrations={migrate(){},rollback(){},fresh(){},status:async env=>{if(env.noHistory)throw new Error('confidential');return [{status:env.invalidServices?'pending':'up'}]}};
export async function createApp({environment:env,mode,migrate}){
if(mode!=='command'||migrate!==false)throw new Error('unexpected boot');
state.boots++;
const invalid=env.invalidServices;
const container={resolve(){return {
check:async()=>({ready:true,checks:{database:'ok',redis:'skipped'}}),schema:async()=>true,
exists:async()=>{if(invalid)throw new Error('confidential');return false},
get:()=> 'redis://example.test'
}}};
return {operations:env.rls,application:{run:fn=>fn(container)},queueServices:{countForMetrics:async()=>{if(invalid)throw new Error('confidential');return 2}},
queueCapabilities:{controller:env.redis},config:{appKeyPrefix:'inventory'},
invoke:async(_,fn)=>fn({database:{execute:async query=>{
state.query=query;
if(query.text.includes('AS readable'))return [{readable:true}];
return query.params[0]===null||query.params[0]==='products'?[{name:'products',columns:['id']}]:[];
}}}),
context:{container,dispose(){state.disposed++}}};
}
`;

async function application() {
	const root = await mkdtemp(join(tmpdir(), 'diagnostics-'));

	const application = join(root, 'app.ts');

	await writeFile(application, fixture);
	const { state } = await import(application);

	const project = { root, application };

	const run = (name: Diagnostic, args: string[] = [], env = {}) =>
		runTool(name, project, args, env);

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
	await run('event:list');
	await run('policy:list');
	await run('model:show', ['Product']);
	await run('route:list', ['--path=admin', '--json']);
	expect(logs.map((line) => JSON.parse(line))).toMatchObject([
		{ bun: Bun.version, models: 1, policies: 1, routes: 2 },
		{ mail: 'smtp' },
		['stock.listener'],
		['catalog'],
		{ name: 'Product', columns: ['id'] },
		[{ path: '/admin', method: 'GET', middleware: ['auth'] }],
	]);
	expect(logs.join('')).not.toContain('confidential');
	await run('route:list');
	await run('route:list', ['--path', 'absent']);
	expect(logs.slice(-3)).toEqual([
		'GET     /admin [auth]',
		'POST    /help',
		'No routes registered.',
	]);
	await expect(run('model:show')).rejects.toThrow('requires');
	await expect(run('model:show', ['None'])).rejects.toThrow('registered model');
	await expect(run('about', [], { missing: true })).rejects.toThrow('configuration');
	await expect(run('config:show', [], { invalid: true })).rejects.toThrow(
		'Check application configuration and registrations.',
	);
	expect(state.boots).toBe(0);
});

test('database commands parameterize catalog queries under the runtime role and always dispose', async () => {
	await using app = await application();

	const { run, state, logs } = app;

	await run('db:show');
	expect(state.query.params).toEqual([null]);
	await run('db:table', ['products']);
	expect(logs.map((line) => JSON.parse(line))).toMatchObject([
		{ schema: 'public', tables: [{ name: 'products' }] },
		{ name: 'products', columns: ['id'] },
	]);
	const input = "private' OR true";

	await expect(run('db:table', [input])).rejects.toThrow('readable public table');
	expect(state.query.params).toEqual([input]);
	expect(state.query.text).not.toContain(input);
	expect(state.query.text).toContain('has_table_privilege');
	expect(state.disposed).toBe(3);
});

test('doctor reads probes and reports failed checks without messages or credentials', async () => {
	await using app = await application();

	const { run, state, logs } = app;

	await run('doctor');
	expect(logs.at(-1)).toContain('"ready": true');
	await run('doctor', [], { invalidServices: true });
	expect(process.exitCode).toBe(1);
	expect(logs.at(-1)).toContain('"ready": false');
	expect(logs.at(-1)).toContain('"storageRead": false');
	expect(logs.at(-1)).toContain('"outstanding": 1');
	await run('doctor', [], { noHistory: true, rls: true });
	expect(logs.at(-1)).toContain('workspace-scoped');
	expect(logs.at(-1)).toContain('"outstanding": null');
	expect(logs.join('')).not.toContain('confidential');
	expect(state.disposed).toBe(3);
});

test('queue:monitor reads bounded stream state under application keys and applies unfinished threshold', async () => {
	await using app = await application();

	const { project, logs, run, state } = app;

	await run('queue:monitor');
	expect(logs.at(-1)).toContain('"unfinished": 0');
	await expect(run('queue:monitor', ['--max=-1'])).rejects.toThrow('integer');
	await runDiagnostic(
		'queue:monitor',
		project,
		['--max=4'],
		{ redis: 'on' },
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
