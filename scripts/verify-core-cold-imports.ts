#!/usr/bin/env bun
/** Evaluate supported compiled public imports in fresh consumers before checking identity. */
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const packageDirectory = join(import.meta.dir, '../packages/strata-core');

const manifest = await readFile(join(packageDirectory, 'package.json'), 'utf8');

const packageManifest = JSON.parse(manifest);

assert.equal(packageManifest.name, '@getstrata/core');
assert.equal(Object.hasOwn(packageManifest.exports, './testing'), false);
assert.equal(Object.hasOwn(packageManifest.imports ?? {}, '#strata-test-state'), false);
for (const path of [
	'dist/entries/testing.js',
	'dist/internal/testingState.js',
	'dist/core/testing.d.ts',
	'dist/core/testingState.d.ts',
]) {
	assert.equal(
		await Bun.file(join(packageDirectory, path)).exists(),
		false,
		path + ' must be retired',
	);
}

const root = await mkdtemp(join(tmpdir(), 'strata-core-cold-imports-'));

const failures: unknown[] = [];

const scenarios = [
	['token-first', ['@getstrata/core/contracts/token']],
	['auth-context-first', ['@getstrata/core/auth/authContext']],
	['bindings-alone', ['@getstrata/core/database/bindings']],
	['bindings-model', ['@getstrata/core/database/bindings', '@getstrata/core/database/model']],
	['model-bindings', ['@getstrata/core/database/model', '@getstrata/core/database/bindings']],
	['root-first', ['@getstrata/core']],
	['errors-first', ['@getstrata/core/errors/http']],
	['queue-first', ['@getstrata/core/queue/failedJobService']],
	['scheduler-first', ['@getstrata/core/scheduler/schedule']],
] as const;

try {
	// Copy compiled bytes and manifest ONLY: no repository tsconfig, source files or aliases.
	const consumerModules = join(root, 'node_modules');

	const copiedPackage = join(consumerModules, '@getstrata/core');

	await mkdir(copiedPackage, { recursive: true });
	await writeFile(join(root, 'package.json'), '{"type":"module"}\n');
	await writeFile(join(copiedPackage, 'package.json'), manifest);
	await cp(join(packageDirectory, 'dist'), join(copiedPackage, 'dist'), { recursive: true });
	// Resolve existing peer/dependency installations from the selected package's ancestors.
	// Nearest modules win; no installation, source framework links or second core package.
	const linked = new Set<string>();

	for (let directory = packageDirectory; ; directory = dirname(directory)) {
		let entries: string[] = [];

		const modules = join(directory, 'node_modules');

		try {
			entries = await readdir(modules);
		} catch (error) {
			if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
				throw error;
			}
		}
		for (const name of entries) {
			// A cold consumer with tracing disabled can resolve all other framework dependencies.
			if (
				name.startsWith('.') ||
				name === '@getstrata' ||
				name === '@opentelemetry' ||
				name === '@node-saml'
			) {
				continue;
			}

			if (name.startsWith('@')) {
				await mkdir(join(consumerModules, name), { recursive: true });
				for (const child of await readdir(join(modules, name))) {
					const identity = `${name}/${child}`;

					if (linked.has(identity)) {
						continue;
					}

					await symlink(join(modules, name, child), join(consumerModules, identity));
					linked.add(identity);
				}
			} else if (!linked.has(name)) {
				await symlink(join(modules, name), join(consumerModules, name));
				linked.add(name);
			}
		}

		if (dirname(directory) === directory) {
			break;
		}
	}

	for (const [name, imports] of scenarios) {
		const file = join(root, `${name}.mjs`);

		await writeFile(
			file,
			`import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
assert.throws(()=>createRequire(import.meta.url).resolve('@opentelemetry/api'));
assert.throws(()=>createRequire(import.meta.url).resolve('@node-saml/node-saml'));
// These are the FIRST framework imports in this fresh process.
for(const specifier of ${JSON.stringify(imports)})await import(specifier);
const [root,base,model,definitions,errors,jobs]=await Promise.all([
 import('@getstrata/core'),import('@getstrata/core/database/tableQuery'),
 import('@getstrata/core/database/model'),import('@getstrata/core/database/definitions'),
 import('@getstrata/core/errors/http'),import('@getstrata/core/queue/failedJobService'),
]);
const tracing=await import('@getstrata/core/tracing/tracingMiddleware');
assert.equal(tracing.createTracingRuntimeIfEnabled({env:{OTEL_SDK_DISABLED:'true'}}),undefined);
assert.throws(
 ()=>tracing.createTracingRuntimeIfEnabled({env:{OTEL_SDK_DISABLED:'true'},maxQueueSize:0}),
 /Invalid tracing maxQueueSize/,
);
const retiredTesting='@getstrata/core/testing';
await assert.rejects(()=>import(retiredTesting));
const uploadApi = await import('@getstrata/core/http/parseMultipartUpload');
const httpApi = await import('@getstrata/core/http');
assert.strictEqual(root.UploadedFile, uploadApi.UploadedFile);
assert.strictEqual(httpApi.UploadedFile, uploadApi.UploadedFile);
const scheduler = await import('@getstrata/core/scheduler/schedule');
assert.equal(typeof root.SchedulerRunError, 'function');
assert.strictEqual(root.SchedulerRunError, scheduler.SchedulerRunError);
const due = new scheduler.Schedule().command('* * * * *', 'failing task', () => { throw Error('task failure'); });
await assert.rejects(
 () => root.runDueScheduledTasks(due, new Date(), { coordination: 'single-runner', namespace: 'cold:schedule' }),
 error => error instanceof scheduler.SchedulerRunError && error.failedTasks[0] === 'failing task',
);
const mediaApi = await import('@getstrata/core/media/imageTransform');
const mediaInput = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));
const transformedImage = await mediaApi.transformImageContents(mediaInput, {width:4,format:'webp',withoutEnlargement:false,contentType:'image/png'});
assert.equal(transformedImage.width,4);
const mediaForm = new FormData();
mediaForm.set('file',new File([transformedImage.body],'photo.webp',{type:transformedImage.contentType}));
const mediaUpload = await root.parseMultipartUploadStream(new Request('https://example.test/upload',{method:'POST',body:mediaForm}));
assert.ok(mediaUpload instanceof uploadApi.UploadedFile);
const storageApi = await import('@getstrata/core/storage/storage');
const mediaStorage = new storageApi.LocalStorageDriver(new URL('./upload-smoke/',import.meta.url).pathname);
const mediaPath = await mediaUpload.store(mediaStorage,'images');
assert.deepEqual(new Uint8Array(await mediaStorage.get(mediaPath)),transformedImage.body);
await mediaStorage.delete(mediaPath);
for (const name of ['setNodeSamlLoaderForTests','resetMemoryThrottleForTests','resetMemoryLoginThrottleForTests','resetDnsLookupForTests','setDnsLookupForTests']) {
 assert.equal(name in root, false, name+' must be replaced by an owner-injected dependency');
}
for (const subpath of ${JSON.stringify(Object.keys(JSON.parse(manifest).exports))}) {
 const specifier = subpath === '.' ? '@getstrata/core' : '@getstrata/core/'+subpath.slice(2);
 const normal=await import(specifier);
 for (const [name,value] of Object.entries(normal)) {
  if(name !== 'default' && name in root) assert.strictEqual(value,root[name],specifier+' must share '+name);
 }
 for(const name of Object.keys(normal))assert.equal(name.endsWith('ForTests'),false,specifier+' must not expose '+name);
}
// Development secrets and their carriers retain identity across public entry paths.
const devEnv={APP_ENV:'local',APP_KEY_PREFIX:'cold-import'};
const keyPrefixApi=await import('@getstrata/core/runtime/appKeyPrefix');
const jwtApi=await import('@getstrata/core/auth/jwt');
assert.equal('signJwt' in keyPrefixApi,false);
assert.equal('Model' in keyPrefixApi,false);
const rootJwtSecret=root.requireConfiguredSecret(['JWT_SECRET'],'jwt-secret',devEnv);
assert.equal(keyPrefixApi.requireConfiguredSecret(['JWT_SECRET'],'jwt-secret',devEnv),rootJwtSecret);
assert.equal(jwtApi.jwtOptionsFromEnvironment(devEnv).secret,rootJwtSecret);
assert.notEqual(keyPrefixApi.requireConfiguredSecret(['JWT_SECRET'],'jwt-secret',{...devEnv,APP_KEY_PREFIX:'other-app'}),rootJwtSecret);
// Each owner captures its dependencies instead of consulting mutable package state.
const throttleApi=await import('@getstrata/core/http/memoryThrottleMiddleware');
let throttleNow=0;
const throttle=root.createMemoryThrottleMiddleware({maxAttempts:1,decaySeconds:60,now:()=>throttleNow});
const otherThrottle=throttleApi.createMemoryThrottleMiddleware({maxAttempts:1,decaySeconds:60,now:()=>0});
const throttleRequest=new Request('https://example.test/');
try{
 for(const owner of [throttle,otherThrottle]){
  assert.equal((await owner(throttleRequest,async()=>new Response('ok'))).status,200);
  assert.equal((await owner(throttleRequest,async()=>new Response('ok'))).status,429);
 }
 throttleNow+=60000;
 assert.equal((await throttle(throttleRequest,async()=>new Response('ok'))).status,200);
 assert.equal((await otherThrottle(throttleRequest,async()=>new Response('ok'))).status,429);
}finally{throttle.dispose();otherThrottle.dispose();}
const outbound=await import('@getstrata/core/security/safeUrl');
let firstDns=0,secondDns=0;
const [firstTarget,secondTarget]=await Promise.all([
 outbound.resolveSafeOutboundTarget('https://owned.invalid/hook',{production:true,lookup:async()=>{
  firstDns++;await Promise.resolve();return [{address:'1.1.1.1',family:4}];
 }}),
 outbound.resolveSafeOutboundTarget('https://owned.invalid/hook',{production:true,lookup:async()=>{
  secondDns++;await Promise.resolve();return [{address:'2.2.2.2',family:4}];
 }}),
]);
assert.deepEqual(firstTarget.addresses,['1.1.1.1']);
assert.deepEqual(secondTarget.addresses,['2.2.2.2']);
assert.equal(firstDns,1);assert.equal(secondDns,1);
await assert.rejects(()=>outbound.resolveSafeOutboundTarget('https://owned.invalid/hook',{
 production:true,allowPrivate:true,lookup:async()=>[{address:'127.0.0.1',family:4}],
}),/blocked host/);
const samlApi=await import('@getstrata/core/auth/saml/samlServiceProvider');
let samlLoads=0;
const samlLoader=label=>async()=>{
 samlLoads++;
 return {SAML:class{
  async getAuthorizeUrlAsync(){return label;}
  async validatePostResponseAsync(){return {profile:null,loggedOut:false};}
 }};
};
const samlOptions={
 idpSsoUrl:'https://idp.invalid/sso',idpCert:'synthetic-certificate',
 spEntityId:'https://app.invalid/metadata',acsUrl:'https://app.invalid/acs',
 idpIssuer:'https://idp.invalid/metadata',
 replayStore:new samlApi.InMemorySamlAssertionReplayStore(),
 loadNodeSaml:samlLoader('first'),
};
const firstSaml=new samlApi.SamlServiceProvider(samlOptions);
samlOptions.loadNodeSaml=samlLoader('second');
const secondSaml=root.createSamlServiceProvider({
 ...samlOptions,replayStore:new samlApi.InMemorySamlAssertionReplayStore(),
});
assert.deepEqual(await Promise.all([
 firstSaml.authorizationUrl('state'),secondSaml.authorizationUrl('state'),
]),['first','second']);
assert.equal(samlLoads,2);
assert.equal(await firstSaml.authorizationUrl('again'),'first');
assert.equal(samlLoads,2);
const authOutcome = await import('@getstrata/core/auth/authOutcome');
const persistence = await import('@getstrata/core/database/errors');
assert.strictEqual(root.AuthenticationRequiredError, authOutcome.AuthenticationRequiredError);
assert.strictEqual(root.RecordNotFoundError, persistence.RecordNotFoundError);
for (const [ErrorType, status] of [[authOutcome.AuthenticationRequiredError,401],[persistence.RecordNotFoundError,404]]) {
 const failure = new ErrorType('neutral failure');
 assert.equal('status' in failure, false);
 assert.equal(errors.toHttpError(failure).status,status);
 assert.equal(errors.toHttpError(failure).message,'neutral failure');
}
assert.strictEqual(root.TableQuery,base.TableQuery);
assert.equal('getTableBinding' in base,false);
assert.strictEqual(root.Model,model.Model);
assert.strictEqual(model.defineModel,root.defineModel);
const tokens = await import('@getstrata/core/contracts/token');
const registry = await import('@getstrata/core/queue/jobRegistry');
const services = await import('@getstrata/core/contracts/services');
assert(tokens.isServiceToken(registry.QUEUE_JOB_REGISTRY_TOKEN));
services.valueService(registry.QUEUE_JOB_REGISTRY_TOKEN,new registry.JobRegistry());
assert.throws(()=>services.valueService({name:'core.queueJobRegistry'},new registry.JobRegistry()));
assert.strictEqual(definitions.defineModel,root.defineModel);
// Exercise construction too: identical class exports alone cannot detect duplicated definition brands.
const bindings = await import('@getstrata/core/database/bindings');
class ColdModel extends model.defineModel({table:'cold_models',fields:{id:model.field.number(),body:model.field.string()}}) {}
assert.doesNotThrow(()=>bindings.createDatabaseBindings({default:'main',connections:{main:{url:'postgres://strata@127.0.0.1:1/unopened'}},models:[ColdModel]}));
assert.strictEqual(model.modelEffects,definitions.modelEffects);
assert.strictEqual(jobs.FailedJobService,root.FailedJobService);
for(const removed of ['BaseRepository','RepositoryQuery','defineRepository','repositoryEffects','createModel']){
 for(const entry of [model,root,definitions]) assert.equal(removed in entry,false);
}
for(const path of ['database/baseRepository','database/repositoryQuery','queue/failedJobRepository']){
 await assert.rejects(import('@getstrata/core/'+path));
}
// Queue services and job runners ship in separate bundles; the runner classifies the services'
// tenant failures by identity, so every public pairing must share one QueueJobTenantError.
const tenantErrors=await import('@getstrata/core/queue/jobTenantError');
assert.strictEqual(root.QueueJobTenantError,tenantErrors.QueueJobTenantError);
// Boot validation and every subsystem reader raise one EnvValidationError, whichever entry
// an application imported the reader from.
const envSchema=await import('@getstrata/core/config/envSchema');
for(const [entry,call] of [
 ['@getstrata/core/mail/mailer',m=>m.createMailDriver({MAIL_DRIVER:'Smtp'})],
 ['@getstrata/core/http/proxyTrust',m=>m.proxyTrustFromEnvironment({TRUSTED_PROXY_HOPS:'x'})],
 ['@getstrata/core/http/bodySizeLimitMiddleware',m=>m.resolveMaxBodyBytes('12O')],
 ['@getstrata/core/security/tokenExpiry',m=>m.resolveDefaultTokenExpiryDays('0')],
 ['@getstrata/core',m=>m.createMailDriver({MAIL_DRIVER:'Smtp'})],
]){
 const module=await import(entry);
 assert.throws(()=>call(module),error=>error instanceof envSchema.EnvValidationError,entry+' must raise the canonical EnvValidationError.');
}
// Job discovery recognises subclasses by identity, so both public Job exports are one class.
const queueApi=await import('@getstrata/core/queue');
const jobModule=await import('@getstrata/core/queue/job');
assert.strictEqual(root.Job,jobModule.Job);assert.strictEqual(queueApi.Job,jobModule.Job);
const {JobRegistry}=await import('@getstrata/core/queue/jobRegistry');
for(const servicesEntry of ['@getstrata/core/queue/createAppQueue','@getstrata/core/queue/queueServices']){
 for(const runnerEntry of ['@getstrata/core/queue/jobRunner','@getstrata/core/queue/publicQueue']){
  const {createQueueServices}=await import(servicesEntry);
  const {runQueueJob}=await import(runnerEntry);
  const services=createQueueServices({
   invoke:async(_envelope,work)=>work({database:{}}),
   attemptEnvelope:()=>({kind:'job',actor:{kind:'system',policy:'cold.job'},tenant:{id:5}}),
   recoveryEnvelope:()=>({kind:'command',actor:{kind:'system',policy:'cold.recovery'}}),
  });
  let recorded=0;
  const registry=new JobRegistry();
  registry.register('cold.job',()=>({handle:async()=>{}}));
  await assert.rejects(()=>runQueueJob({name:'cold.job',jobId:'cold-job',attempts:0,payload:{}},{runAttempt:services.runAttempt.bind(services),recordFailure:async()=>{recorded++;}},registry,{retryPolicy:{maxAttempts:3,backoffMs:0}}),error=>{
   assert.ok(error instanceof root.QueueJobTenantError,servicesEntry+' with '+runnerEntry+' must raise the canonical tenant error.');
   assert.equal(error.permanent,true);return true;
  });
  assert.equal(recorded,1,servicesEntry+' with '+runnerEntry+' must record the tenant failure once.');
 }
}
const names=['BadRequestError','ConflictError','ForbiddenError','HttpError','InternalServerError','InvalidCredentialsError','isHttpErrorLike','NotFoundError','PayloadTooLargeError','PreconditionFailedError','toHttpError','UnauthorizedError','UnprocessableEntityError','ValidationError'];
assert.deepEqual(Object.keys(errors).sort(),names.sort(),'The supported leaf export surface must remain exact.');
for(const name of names)assert.strictEqual(root[name],errors[name],name+' must have one public identity.');
const details={owned:'cold-import'};
const constructors=['BadRequestError','ConflictError','ForbiddenError','InternalServerError','InvalidCredentialsError','NotFoundError','PayloadTooLargeError','PreconditionFailedError','UnauthorizedError','UnprocessableEntityError','ValidationError'];
for(const name of constructors){
 assert.equal(typeof errors[name],'function',name+' must remain a constructor.');
 const value=new errors[name]('owned failure',details);
 assert.ok(value instanceof root.HttpError,name+' must construct the canonical HttpError.');assert.ok(value instanceof root[name],name+' must retain its root constructor identity.');
 assert.strictEqual(value.details,details);assert.strictEqual(errors.toHttpError(value),value);
}
const invalidCredentials=new errors.InvalidCredentialsError('owned credentials',details);
assert.ok(invalidCredentials instanceof root.UnauthorizedError,'Invalid credentials must retain unauthorized inheritance.');
assert.equal(invalidCredentials.status,401);assert.strictEqual(root.toHttpError(invalidCredentials),invalidCredentials);
const direct=new errors.HttpError(418,'owned status',details);
assert.equal(direct.status,418);assert.strictEqual(root.toHttpError(direct),direct);
let caught;
try{throw new errors.NotFoundError('owned missing',details);}catch(error){caught=error;}
assert.ok(caught instanceof root.NotFoundError);assert.ok(caught instanceof root.HttpError);
assert.equal(caught.status,404);assert.strictEqual(root.toHttpError(caught),caught);
const {normalizeTenantHostname}=await import('@getstrata/core/tenant/publicTenantHost');
assert.throws(()=>normalizeTenantHostname('user@host'),error=>{
 assert.ok(error instanceof root.ForbiddenError);assert.equal(error.status,403);
 assert.strictEqual(errors.toHttpError(error),error);return true;
});
const {runWithEstablishedAuth,establishedAuthReader}=await import('@getstrata/core/auth/authReader');
const request=new Request('https://cold-import.example.test');
await assert.rejects(()=>runWithEstablishedAuth(request,{user:null,credentialSource:null},()=>establishedAuthReader.requireUser(request)),error=>{
 assert.ok(error instanceof root.AuthenticationRequiredError);assert.equal("status" in error,false);
 const mapped=errors.toHttpError(error);assert.ok(mapped instanceof root.UnauthorizedError);assert.equal(mapped.status,401);return true;
});
console.log('PASS cold public imports '+${JSON.stringify(name)});
`,
		);
		const child = Bun.spawn([process.execPath, file], {
			cwd: root,
			env: {
				...Object.fromEntries(
					Object.entries(process.env).filter(([key]) =>
						['PATH', 'HOME', 'TMPDIR', 'USER', 'SHELL'].includes(key),
					),
				),
				OTEL_SDK_DISABLED: 'true',
			},
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 30000,
			killSignal: 'SIGKILL',
		});

		const results = await Promise.allSettled([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		] as const);

		const errors = results.flatMap((result) =>
			result.status === 'rejected' ? [result.reason] : [],
		);

		const [terminal, out, err] = results;

		const output = `${out.status === 'fulfilled' ? out.value : ''}${err.status === 'fulfilled' ? err.value : ''}`;

		if (terminal.status === 'fulfilled') {
			try {
				assert.equal(terminal.value, 0, `${name}: ${output}`);
				assert.ok(output.includes(`PASS cold public imports ${name}`), output);
			} catch (error) {
				errors.push(error);
			}
		}

		if (errors.length === 1) {
			throw errors[0];
		}

		if (errors.length > 1) {
			throw new AggregateError(errors, `${name} child observations failed.`);
		}
	}
} catch (error) {
	failures.push(error);
} finally {
	try {
		await rm(root, { recursive: true, force: true });
	} catch (error) {
		failures.push(error);
	}
}

if (failures.length === 1) {
	throw failures[0];
}

if (failures.length > 1) {
	throw new AggregateError(failures, 'Cold import verification and cleanup failed.');
}

console.log(
	`Cold public imports and canonical class identities OK (${scenarios.length} fresh processes; ${packageDirectory}).`,
);
