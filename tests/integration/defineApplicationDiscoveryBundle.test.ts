import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createIsolatedPostgres } from '../helpers/isolatedPostgres';

test('a bundled application uses explicit discovery without directory imports', async () => {
	const database = await createIsolatedPostgres('discovery_bundle');

	const root = await mkdtemp(join(tmpdir(), 'strata-discovery-bundle-'));

	try {
		await symlink(join(import.meta.dir, '../../node_modules'), join(root, 'node_modules'), 'dir');
		for (const [directory, name] of [
			['src/modules/poison', 'index.ts'],
			['src/jobs', 'poison.ts'],
			['src/listeners', 'poison.ts'],
		] as const) {
			await mkdir(join(root, directory), { recursive: true });
			await writeFile(join(root, directory, name), 'throw new Error("unexpected discovery");');
		}

		await writeFile(
			join(root, 'tsconfig.json'),
			JSON.stringify({
				compilerOptions: {
					module: 'Preserve',
					moduleResolution: 'bundler',
					paths: {
						'#core/*': [join(import.meta.dir, '../../src/core/*')],
						'#bootstrap/*': [join(import.meta.dir, '../../src/bootstrap/*')],
					},
				},
			}),
		);
		await writeFile(
			join(root, 'entry.ts'),
			`
import {buildApplication,bootApplication,defineApplication} from '#bootstrap/application';
import {defineAuth} from '#bootstrap/auth/accounts';
import { defineModel, field } from '#core/database/modelAuthoring';
import {Job} from '#core/queue/index';
import {resourceService} from '#core/contracts/services';
import {createServiceToken} from '#core/contracts/token';
let handled=0, booted=0;
class BundledJob extends Job {
 static jobName='bundle.declared';
 async handle(){handled++;}
}
class User extends defineModel({
 table:'users',
 fields:{id:field.number(),email:field.string(),name:field.string()},
 defaultOrderBy:{column:'id',direction:'ASC'},
}) {}
const app=defineApplication({
 name:'bundled',
 auth:defineAuth({model:User,guards:['api'],mfa:false,emailVerification:false}),
 register:{
  modules:[{
   name:'bundled', jobs:[BundledJob],
   commands:[{name:'bundle:report',description:'Show bundled report',run(){}}],
   schedule(schedule){schedule.task('* * * * *','bundle.task',()=>{});},
   providers:[resourceService(createServiceToken('bundled.probe'),{create:()=>({name:'bundled.probe',open(){booted++;return {ok:true,value:true};},close(){}})})]
  }],
  jobs:[],listeners:[],observers:[],models:[User],policies:[],providers:[],schedule(){},languages:[]
 },
});
const root=process.env.DISCOVERY_ROOT;
const modules=await (await buildApplication(app,{root})).loadModules();
const commands=modules[0].commands.map(({name})=>name);
if(booted!==0)throw Error('Module discovery started an application provider.');
const boot=await bootApplication(app,{
 root,
 mode:'command',
 environment:{
  APP_ENV:'testing',CACHE_DRIVER:'array',QUEUE_DRIVER:'sync',TENANCY_DRIVER:'none',
  FRONTEND_MODE:'api',DATABASE_URL:process.env.DATABASE_URL,APP_URL:'http://localhost:3000',
  SESSION_SECRET:'bundled-session-secret-long-enough',
  SIGNED_URL_SECRET:'bundled-signature-secret-long-enough'
 }
});
try {
 const job=boot.registry.create(BundledJob.jobName);
 if(!job)throw Error('Missing bundled job');
 await job.handle({});
 const schedule=await boot.schedule();
 const tasks=schedule.tasksList().map(({name})=>name);
 console.log('DISCOVERY_RESULT '+JSON.stringify({handled,booted,commands,tasks}));
} finally {
 const stop=await boot.application.stop();
 if(!stop.successful)throw Error('Bundled cleanup failed');
}
`,
		);

		const built = await Bun.build({
			tsconfig: join(root, 'tsconfig.json'),
			entrypoints: [join(root, 'entry.ts')],
			outdir: join(root, 'bundle'),
			target: 'bun',
		});

		if (!built.success) {
			throw new AggregateError(built.logs, 'Application bundle failed');
		}

		await rm(join(root, 'entry.ts'));
		const child = Bun.spawn(
			[
				process.execPath,
				'--tsconfig-override',
				join(root, 'tsconfig.json'),
				join(root, 'bundle/entry.js'),
			],
			{
				cwd: root,
				env: { ...process.env, DISCOVERY_ROOT: root, DATABASE_URL: database.url },
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: 30_000,
			},
		);

		const [exit, output, errors] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);

		if (exit !== 0) {
			throw new Error(`Bundled application exited ${exit}: ${errors}`);
		}

		const result = output.split('\n').find((line) => line.startsWith('DISCOVERY_RESULT '));

		if (!result) {
			throw new Error('Bundled application produced no discovery observation.');
		}

		expect(JSON.parse(result.slice('DISCOVERY_RESULT '.length))).toEqual({
			handled: 1,
			booted: 1,
			commands: ['bundle:report'],
			tasks: ['auth-credential-prune', 'prune', 'bundle.task'],
		});
	} finally {
		await rm(root, { recursive: true, force: true });
		await database.drop();
	}
});
