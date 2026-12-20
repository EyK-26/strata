/** Actual generated CLI, route inventory, API-only OpenAPI and HTTP smoke acceptance. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { SQL } from 'bun';

import { postgresUrlOptions } from '../src/core/database/postgresNative';
import { throwFailures } from '../tests/helpers/childSupervisor.ts';
import {
	runtimeFixtureAdminEmail,
	verifyGeneratedAuthHttp,
	verifyGeneratedScimHttp,
} from '../tests/helpers/generatedAuthHttp.ts';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp.ts';
import { withIsolatedPostgres } from '../tests/helpers/isolatedPostgres.ts';

const repoRoot = join(import.meta.dir, '..');

const args = process.argv.slice(2);

assert.ok(
	args.every((arg) => ['--http', '--openapi', '--production-rls'].includes(arg)),
	'Unknown generated-runtime verification option.',
);
const selectedChecks = args.includes('--openapi') || args.includes('--http');

const checkOpenApi = !selectedChecks || args.includes('--openapi');

const checkHttp = !selectedChecks || args.includes('--http');

if (checkHttp) {
	assert.ok(
		process.env.REDIS_URL?.trim(),
		'HTTP runtime acceptance requires explicit Redis infrastructure.',
	);
}

// Production RLS exercises https host routing, explicit migration/operations authority,
// and a restricted runtime login with grants confined to this fixture database.
const productionRls = args.includes('--production-rls');

const credentialAttemptLimit = 9;

const fixture = await createGeneratedSecurityApp('rls', ['--frontend=react'], {
	runtimeRole: productionRls ? 'dedicated' : undefined,
});

const runtimeRole = decodeURIComponent(new URL(fixture.runtimeUrl).username);

const failures: unknown[] = [];

let server: ReturnType<typeof Bun.spawn<'ignore', 'pipe', 'pipe'>> | undefined;

let serverObservation: Promise<PromiseSettledResult<unknown>[]> | undefined;

let diagnostic = '';

try {
	const operationsUrl = fixture.operationsUrl;

	assert.ok(operationsUrl, 'RLS verification requires separate operations credentials.');
	const operationsRole = decodeURIComponent(new URL(operationsUrl).username);

	const cli = join(fixture.app, 'node_modules/@getstrata/cli/cli.ts');

	const env: Record<string, string | undefined> = {
		...process.env,
		DATABASE_URL: fixture.runtimeUrl,
		APP_DATABASE_URL: fixture.runtimeUrl,
		OPERATIONS_DATABASE_URL: operationsUrl,
		MIGRATION_DATABASE_URL: fixture.migrationUrl,
		APP_ENV: productionRls ? 'production' : 'local',
		APP_DEBUG: 'false',
		APP_NAME: 'Strata',
		APP_KEY_PREFIX: `runtime_${crypto.randomUUID()}`,
		APP_URL: productionRls ? 'https://q01.example.test' : 'http://localhost:3000',
		API_PREFIX: '/api',
		FRONTEND_MODE: 'react',
		TENANCY_DRIVER: 'rls',
		AUTH_DEV_HEADERS: 'false',
		AUTH_BASIC_ENABLED: 'true',
		SESSION_COOKIE_NAME: 'contract_session',
		CSRF_COOKIE_NAME: 'contract_csrf',
		LOGIN_RATE_LIMIT_PER_WINDOW: String(credentialAttemptLimit),
		FEATURE_API_TOKENS: 'true',
		FEATURE_MFA: 'true',
		FEATURE_EMAIL_VERIFICATION: 'true',
		FEATURE_SCIM: 'true',
		SCIM_BEARER_TOKEN: '',
		SCIM_TENANT_TOKENS:
			'1:q01-scim-tenant-1-directory-credential,2:q01-scim-tenant-2-directory-credential',
		FEATURE_SAML: 'false',
		FEATURE_OAUTH: 'false',
		FEATURE_REGISTRATION: 'true',
		FEATURE_PUBLIC_READS: 'false',
		CACHE_DRIVER: checkHttp ? 'redis' : (process.env.CACHE_DRIVER ?? 'array'),
		QUEUE_DRIVER: 'sync',
		MAIL_DRIVER: 'log',
		MAIL_ALLOW_LOG_IN_PRODUCTION: 'true',
		SESSION_SECRET: 'generated-runtime-fixture-session-secret-32-characters',
		TOKEN_HASH_PEPPER: 'generated-runtime-fixture-pepper',
		API_TOKEN_DEFAULT_EXPIRY_DAYS: '30',
		KMS_ENCRYPTION_KEYRING: JSON.stringify({
			version: 2,
			activeKeyId: 'fixture',
			encryptionKeys: { fixture: Buffer.alloc(32, 17).toString('base64') },
			lookupKey: Buffer.alloc(32, 241).toString('hex'),
		}),
		METRICS_TOKEN: crypto.randomUUID(),
		PORT: '0',
		HOST: '127.0.0.1',
	};

	delete env.DOGFOOD_APP;
	delete env.STRATA_SCHEMA;

	if (productionRls) {
		// The production runtime sees only its own restricted URL; migrations get theirs below.
		for (const name of [
			'MIGRATION_DATABASE_URL',
			'RLS_TEST_DATABASE_URL',
			'POSTGRES_PASSWORD',
			'STRATA_APP_PASSWORD',
			'ADMIN_API_TOKEN',
			'MEMBER_API_TOKEN',
		]) {
			delete env[name];
		}
	}

	async function run(
		args: string[],
		options: { cwd?: string; env?: Record<string, string | undefined>; success?: boolean } = {},
	) {
		const child = Bun.spawn([process.execPath, ...args], {
			cwd: options.cwd ?? fixture.app,
			env: { ...(options.env ?? env) },
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 60000,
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

		if (options.success !== false && terminal.status === 'fulfilled') {
			try {
				assert.equal(terminal.value, 0, `Generated CLI ${args[0]} failed:\n${output.slice(-8192)}`);
			} catch (error) {
				errors.push(error);
			}
		}

		throwFailures(errors, 'Generated CLI exit/output collection failed.');

		if (
			terminal.status !== 'fulfilled' ||
			out.status !== 'fulfilled' ||
			err.status !== 'fulfilled'
		) {
			throw new Error('Generated CLI channels did not settle successfully.');
		}

		return { code: terminal.value, output };
	}

	async function capture(stream: ReadableStream<Uint8Array>) {
		const reader = stream.getReader(),
			decoder = new TextDecoder();

		try {
			for (;;) {
				const { value, done } = await reader.read();

				if (done) {
					break;
				}

				diagnostic = (diagnostic + decoder.decode(value, { stream: true })).slice(-32768);
			}
		} finally {
			reader.releaseLock();
		}
	}

	// Execute public APIs from the installed package outside this repo's TS path aliases.
	const outboundProbe = join(fixture.app, 'acceptance-outbound.ts');

	await Bun.write(
		outboundProbe,
		`import assert from 'node:assert/strict';
import {safeFetch} from '@getstrata/core/security/safeFetch';
import {GitHubOAuthProvider} from '@getstrata/core/auth/oauth/providers';
const original=globalThis.fetch;
let address='1.1.1.1', dnsCalls=0;
const requests=[];
const lookup=async hostname=>{dnsCalls++;return [{address,family:4}];};
globalThis.fetch=Object.assign(async(input,init)=>{
  const url=new URL(String(input)), headers=new Headers(init?.headers);
  assert.equal(url.hostname,address,'Every installed consumer must use the shared resolver and pinned target.');
  requests.push({url,headers,body:init?.body});
  if(url.pathname==='/login/oauth/access_token')return Response.json({access_token:'fixture-token'});
  if(url.pathname==='/user')return Response.json({id:42,login:'fixture',email:'unverified@example.test'});
  if(url.pathname==='/user/emails')return Response.json([{email:'verified@example.test',primary:true,verified:true}]);
  return new Response('fixture');
},{preconnect:original.preconnect});
try{
  const response=await safeFetch('https://owned-outbound.invalid/probe',{}, {production:true,lookup});
  assert.equal(await response.text(),'fixture');
  assert.equal(dnsCalls,1);
  assert.equal(requests[0].headers.get('host'),'owned-outbound.invalid');
  const provider=new GitHubOAuthProvider({clientId:'fixture',clientSecret:'fixture-secret',redirectUri:'https://app.example.test/callback',production:true,userAgent:'acceptance-outbound',lookup});
  const {codeVerifier}=provider.createAuthorization('fixture-state');
  assert.deepEqual(await provider.exchangeCode('fixture-code',undefined,{codeVerifier}),{providerUserId:'42',email:'verified@example.test',name:'fixture'});
  assert.equal(JSON.parse(String(requests[1].body)).code_verifier,codeVerifier,'The token exchange must send the PKCE verifier.');
  assert.equal(dnsCalls,4,'Provider token, profile and verified-email calls must share the same resolver.');
  assert.deepEqual(requests.slice(2,4).map(row=>row.headers.get('user-agent')),['acceptance-outbound','acceptance-outbound'],'Provider consumers must use the explicit captured user agent.');
  assert.deepEqual(requests.slice(1).map(row=>row.headers.get('host')),['github.com','api.github.com','api.github.com']);
  address='2.2.2.2';
  assert.equal(await (await safeFetch('https://owned-outbound.invalid/changed',{}, {production:true,lookup})).text(),'fixture');
  assert.equal(dnsCalls,5);
  assert.equal(requests[4].url.hostname,address,'A later resolver answer must replace the prior pinned address.');
  address='127.0.0.1';
  await assert.rejects(()=>safeFetch('https://owned-outbound.invalid/private',{}, {production:true,lookup}));
  await assert.rejects(()=>provider.exchangeCode('private-code',undefined,{codeVerifier}),/private|blocked|not allowed|refus/i);
  assert.equal(dnsCalls,7);
  assert.equal(requests.length,5,'Private DNS answers must be refused before HTTP transport.');
}finally{globalThis.fetch=original;}
console.log('Packed outbound consumers use injected resolvers, address pinning and private-target refusal.');
`,
	);
	await run([outboundProbe]);
	const membershipProbe = join(fixture.app, 'acceptance-membership.ts');

	await Bun.write(
		membershipProbe,
		`import assert from 'node:assert/strict';
import {loadMembershipSnapshot,runWithMembershipContext,runWithMembershipSnapshot,currentOrganizationIds,currentOrgRole} from '@getstrata/core/auth/membershipContext';
import {createMembershipMiddleware} from '@getstrata/core/auth/membershipMiddleware';
import MembershipService from '@getstrata/core/auth/membershipService';
const row=(user,org)=>({id:user,organization_id:org,user_id:user,role:'member',created_at:new Date(0)});
const rowsA=[row(4,7),row(5,9)],rowsB=[row(4,107),row(5,109)];
function lookup(rows){return Object.freeze({
  async listForUser(user){await Promise.resolve();return rows.filter(item=>item.user_id===user);},
  async findMembership(user,org){return (await this.listForUser(user)).find(item=>item.organization_id===org)??null;},
  async listForOrganization(org){return rows.filter(item=>item.organization_id===org);},
  async addMember(){throw new Error('not used');},async removeMember(){throw new Error('not used');},async updateMemberRole(){throw new Error('not used');}
});}
const lookupA=lookup(rowsA),lookupB=lookup(rowsB);
const serviceA=new MembershipService(lookupA),serviceB=new MembershipService(lookupB);
assert.deepEqual(await serviceA.listOrganizationIdsForUser(4),[7]);
assert.deepEqual(await serviceB.listOrganizationIdsForUser(4),[107]);
assert.deepEqual(await serviceA.listOrganizationIdsForUser(5),[9]);
const user=id=>({id,role:'member'});
const [a4,a5,a6,b4]=await Promise.all([loadMembershipSnapshot(lookupA,user(4)),loadMembershipSnapshot(lookupA,user(5)),loadMembershipSnapshot(lookupA,user(6)),loadMembershipSnapshot(lookupB,user(4))]);
assert.equal(Object.isFrozen(a4),true);assert.equal(Object.isFrozen(a4[0]),true);
rowsA[0].organization_id=700;rowsA[0].role='owner';
assert.deepEqual(await serviceA.listOrganizationIdsForUser(4),[700],'The injected lookup still reads its live rows; captured snapshots alone are immutable.');
assert.deepEqual(a4,[{organization_id:7,role:'member'}]);
function gate(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
const enteredA=gate(),enteredB=gate();
function request(snapshot,own,other){return createMembershipMiddleware(snapshot)(new Request('https://app.example.test/member'),async()=>{
  const before=currentOrganizationIds();own?.resolve();if(other)await other.promise;await Promise.resolve();
  assert.deepEqual(currentOrganizationIds(),before);return Response.json(currentOrganizationIds());
});}
const simultaneous=await Promise.all([request(a4,enteredA,enteredB),request(b4,enteredB,enteredA),request(a5),request(a6)]);
assert.deepEqual(await Promise.all(simultaneous.map(response=>response.json())),[[7],[107],[9],[]]);
assert.deepEqual(currentOrganizationIds(),[],'Pre-established snapshot middleware restores its own context; it does not own an Application.');
await runWithMembershipSnapshot(a4,async()=>{
  assert.deepEqual(currentOrganizationIds(),[7]);assert.equal(currentOrgRole(7),'member');
  await runWithMembershipSnapshot(b4,async()=>{await Promise.resolve();assert.deepEqual(currentOrganizationIds(),[107]);});
  assert.deepEqual(currentOrganizationIds(),[7]);
});
assert.deepEqual(currentOrganizationIds(),[]);
assert.deepEqual(await runWithMembershipContext(lookupB,user(5),()=>currentOrganizationIds()),[109]);
for(const reason of [new Error('lookup unavailable'),false]){
  const failing=Object.freeze({...lookupA,async listForUser(){throw reason;}});
  for(const work of [()=>loadMembershipSnapshot(failing,user(4)),()=>runWithMembershipContext(failing,user(4),()=>{throw new Error('must not enter failed snapshot');}),()=>new MembershipService(failing).listOrganizationIdsForUser(4)]){
    let caught=false,actual;try{await work();}catch(error){caught=true;actual=error;}
    assert.equal(caught,true);assert.equal(actual,reason,'Explicit lookup failures retain exact opaque identity.');
    assert.deepEqual(currentOrganizationIds(),[]);
  }
}
console.log('Packed explicit lookup/service injection and immutable pre-established membership snapshots passed overlapping users, restoration and exact failures (not Application ownership).');
`,
	);
	await run([membershipProbe]);
	const errorViewProbe = join(fixture.app, 'acceptance-error-view.ts');

	await Bun.write(
		errorViewProbe,
		`import assert from 'node:assert/strict';
import {createWebErrorView,htmlErrorResponse,notFoundHtmlResponse} from '@getstrata/core/view';
import {webErrorResponse} from '@getstrata/core/http/webErrorResponse';
import {runWithRequestMeta} from '@getstrata/core/http/requestMetaContext';
import {withErrorHandling,withJsonErrorHandling} from '@getstrata/core/http/response';
import {ValidationError} from '@getstrata/core/errors/http';
const request=new Request('https://app.example.test/profile',{headers:{accept:'text/html'}});
const marker='configured-application-error-view';
const render=createWebErrorView({render:input=>marker+':'+input.message});
await runWithRequestMeta({ipAddress:null,userAgent:null,webErrorView:render,viewsEnabled:true},async()=>{
  const error=new ValidationError('first',{name:['required']});
  const direct=await htmlErrorResponse({status:422,title:'first',message:'first',request});
  assert.equal(await direct.text(),marker+':first');
  assert.equal(direct.headers.get('cache-control'),'no-store');
  const mapped=await webErrorResponse(error,request);
  assert.equal(await mapped.text(),marker+':first');
  assert.equal(mapped.headers.get('cache-control'),'no-store');
  const results=await Promise.all(['first','second'].map(message=>withErrorHandling(()=>{throw new ValidationError(message);})(request)));
  for(const [index,response] of results.entries()){
    assert.equal(response.status,422);
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.ok(response.headers.get('content-type')?.includes('text/html'));
    assert.equal(await response.text(),marker+':'+['first','second'][index],'Wrapped errors must use the configured renderer and their own error input.');
  }
  const api=await withJsonErrorHandling(()=>{throw error;})(request);
  assert.equal(api.status,422);
  assert.equal(api.headers.get('cache-control'),'no-store');
  assert.ok(api.headers.get('content-type')?.includes('application/json'));
  assert.deepEqual(await api.json(),{error:'first',details:{name:['required']}});
});
const fallback=await withErrorHandling(()=>{throw new ValidationError('fallback');},{enabled:true,production:true})(request);
assert.equal(fallback.status,422);
assert.equal(fallback.headers.get('cache-control'),'no-store');
const custom404=await notFoundHtmlResponse('private-synthetic-not-found');
assert.equal(custom404.status,404);
assert.equal(custom404.headers.get('cache-control'),'no-store');
assert.equal(await custom404.text(),'private-synthetic-not-found');
const html=await fallback.text();
assert.ok(html.includes('fallback'));
assert.ok(!html.includes(marker));
console.log('Packed error wrapper respects configured HTML, concurrent inputs, API JSON precedence and safe ownerless fallback.');
`,
	);
	await run([errorViewProbe]);
	const privateResponseProbe = join(fixture.app, 'acceptance-private-responses.ts');

	await Bun.write(
		privateResponseProbe,
		`import assert from 'node:assert/strict';
import {privateJsonResponse,jsonResponse} from '@getstrata/core/http/response';
import {ViewRenderer} from '@getstrata/core/view';
const headers=new Headers({'Cache-Control':'public','X-Custom':'retained'});
headers.append('Set-Cookie','one=1; HttpOnly');headers.append('Set-Cookie','two=2; HttpOnly');
const json=privateJsonResponse({id:7},{status:201,headers});
assert.equal(json.status,201);assert.deepEqual(await json.json(),{id:7});
assert.equal(json.headers.get('cache-control'),'private, no-store');
assert.equal(json.headers.get('x-custom'),'retained');
assert.deepEqual(json.headers.getSetCookie(),headers.getSetCookie());
assert.equal(headers.get('cache-control'),'public');
assert.equal(jsonResponse({id:7}).headers.get('cache-control'),null);
const renderer=new ViewRenderer({async render(name,data,options){return name+':'+String(options?.layout);}},'layouts/app');
const defaults=new Headers({'Cache-Control':'private, no-store',Vary:'Accept'});
defaults.append('Set-Cookie','first=1');defaults.append('Set-Cookie','second=2');
const views=renderer.namespace('auth',{headers:defaults});defaults.set('Cache-Control','public');
const overrides=new Headers({'Cache-Control':'no-store'});overrides.append('Set-Cookie','override=1');overrides.append('Set-Cookie','another=2');
const [normal,custom,publicResponse]=await Promise.all([
views.render('login'),views.render('login',{}, {headers:overrides,status:202,statusText:'Accepted'}),
renderer.namespace('catalog').render('index')]);
assert.equal(normal.headers.get('cache-control'),'private, no-store');
assert.deepEqual(normal.headers.getSetCookie(),['first=1','second=2']);
assert.equal(await normal.text(),'auth/login:layouts/app');
assert.equal(custom.status,202);assert.equal(custom.statusText,'Accepted');
assert.equal(custom.headers.get('cache-control'),'no-store');
assert.deepEqual(custom.headers.getSetCookie(),overrides.getSetCookie());
assert.equal(publicResponse.headers.get('cache-control'),null);
console.log('Packed explicit private JSON and namespaced HTML defaults preserve response contracts.');
`,
	);
	await run([privateResponseProbe]);
	const admissionProbe = join(fixture.app, 'acceptance-admission.ts');

	await Bun.write(
		admissionProbe,
		`import assert from 'node:assert/strict';
import {runWithAuthUser,currentAuthUser} from '@getstrata/core/auth/authContext';
import {AuthManager,absentAuth} from '@getstrata/core/auth/guard';
import {PolicyGate} from '@getstrata/core/auth/policy';
import {ForbiddenError} from '@getstrata/core/errors/http';
import {createRequireAuthMiddleware} from '@getstrata/core/http/requireAuthMiddleware';
import {createAuthorizeMiddleware} from '@getstrata/core/http/authorizeMiddleware';
import {createRequireGlobalAdminMiddleware} from '@getstrata/core/http/requireGlobalAdminMiddleware';
import {createRequireAbilityMiddleware} from '@getstrata/core/http/requireAbilityMiddleware';
import {createRequireVerifiedMiddleware} from '@getstrata/core/http/requireVerifiedMiddleware';
import {intendedUrlCookieOptionsFromEnvironment} from '@getstrata/core/auth/intendedUrlCookie';
import {passwordConfirmOptionsFromEnvironment} from '@getstrata/core/auth/passwordConfirmCookie';
import {isEmailVerificationRequired} from '@getstrata/core/auth/emailVerification';
import {isProductionEnv} from '@getstrata/core/runtime/appEnv';
import {createRequirePasswordConfirmMiddleware} from '@getstrata/core/http/requirePasswordConfirmMiddleware';
import {createBodySizeLimitMiddleware} from '@getstrata/core/http/bodySizeLimitMiddleware';
import {withErrorHandling} from '@getstrata/core/http/response';
const policy=Object.freeze({...process.env,FEATURE_EMAIL_VERIFICATION:'true'});
const intended=intendedUrlCookieOptionsFromEnvironment(policy),passwordConfirmation=passwordConfirmOptionsFromEnvironment(policy);
const auth=new AuthManager({authenticate:()=>absentAuth});
const member={id:4,role:'member'};
const json=()=>new Request('https://app.example.test/private',{headers:{accept:'application/json'}});
async function denied(middleware,user,status,message,request=json()){
  let nextCalls=0;
  const response=await runWithAuthUser(user,()=>middleware(request,async()=>{nextCalls++;return new Response('must not run');}));
  assert.equal(nextCalls,0);
  assert.equal(response.status,status);
  assert.deepEqual(await response.json(),{error:message});
  assert.equal(response.headers.get('cache-control'),'no-store','Every canonical JSON admission producer must retain the safe error default.');
}
const ability=createRequireAbilityMiddleware({tokenCan:()=>false,requireAbility(){throw new ForbiddenError('Missing fixture ability.',{auditOnly:'fixture-private-detail'});}},true)('fixture');
{
  await denied(createRequireAuthMiddleware(auth),null,401,'Unauthorized');
  await denied(createAuthorizeMiddleware(new PolicyGate(),auth,'fixture','view'),member,403,'Forbidden');
  await denied(createRequireGlobalAdminMiddleware(),member,403,'Platform admin access required.');
  await denied(ability,member,403,'Missing fixture ability.');
  await denied(createRequireVerifiedMiddleware(auth,isEmailVerificationRequired(policy),intended),member,403,'Your email address is not verified.');
  await denied(createRequirePasswordConfirmMiddleware(passwordConfirmation),null,401,'Authentication required.');
  await denied(createRequirePasswordConfirmMiddleware(passwordConfirmation),member,423,'Password confirmation required.');
  await denied(createBodySizeLimitMiddleware(1),null,413,'Request body exceeds the 1 byte limit.',new Request('https://app.example.test/upload',{method:'POST',headers:{accept:'application/json','content-length':'2'},body:'xx'}));
  const success=await runWithAuthUser({id:4,role:'admin'},()=>createRequireGlobalAdminMiddleware()(json(),async()=>new Response('admitted')));
  assert.equal(success.status,200);
  assert.equal(await success.text(),'admitted');
  assert.equal(success.headers.get('cache-control'),null,'Successful admission does not inherit error cache policy.');
  const html=new Request('https://app.example.test/private',{headers:{accept:'text/html'}});
  const deniedHtml=await runWithAuthUser(member,()=>withErrorHandling(request=>ability(request,async()=>{throw new Error('denied next ran');}),{enabled:true,production:isProductionEnv(policy)})(html));
  assert.equal(deniedHtml.status,403);
  assert.ok(deniedHtml.headers.get('content-type')?.includes('text/html'));
  assert.equal(deniedHtml.headers.get('cache-control'),'no-store');
  assert.equal(currentAuthUser(),null);
}
console.log('Packed admission errors preserve exact contracts, no-store, denial boundaries and successful/HTML behavior.');
`,
	);
	await run([admissionProbe]);
	await run(
		[cli, 'migrate', '--seed', '--verbose'],
		productionRls
			? { env: { ...env, APP_ENV: 'local', MIGRATION_DATABASE_URL: fixture.migrationUrl } }
			: {},
	);

	if (checkHttp) {
		// The generated demo seed supplies one account. Credential isolation also needs a second.
		const seed = join(fixture.app, 'acceptance-account.ts');

		await Bun.write(
			seed,
			`import assert from 'node:assert/strict';
import {createFieldEncryptionCodec} from '@getstrata/core/crypto/fieldEncryption';
import {bootstrapApp} from './src/bootstrap/createApp.ts';
import {accounts} from './src/bootstrap/authDirectory.ts';
import {createUserFactory} from './src/db/factories/UserFactory.ts';
import {User} from './src/models/User.ts';

const app = await bootstrapApp({migrate:false,mode:'command'});
const failures: unknown[] = [];
try {
  assert.ok(app.operations);
  await app.operations({kind:'command',actor:{kind:'system',policy:'fixture.runtime-account'}}, ({database}) =>
    database.transaction(async (selected) => {
      const users = selected.model(User);
      const {emailColumns} = accounts.bindEmails(createFieldEncryptionCodec(process.env));
      const factory = await createUserFactory('StrataDemo!ChangeMe', 1,
        async (values) => (await users.create({}, values)).toObject(), emailColumns);
      const account = await factory.create({
        email:${JSON.stringify(runtimeFixtureAdminEmail)},
        is_admin:true,
        email_verified_at:selected.dialect.timestampValue(new Date()),
      });
      await selected.execute({
        text:"INSERT INTO workspace_memberships (tenant_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')",
        params:[1, account.id],
      });
    }),
  );
} catch (error) {
  failures.push(error);
}
try {
  const stopped = await app.application.stop({reason:'runtime account seeded'});
  assert.ok(stopped.successful, 'Account fixture did not stop cleanly');
} catch (error) {
  failures.push(error);
}
if (failures.length === 1) throw failures[0];
if (failures.length > 1) throw new AggregateError(failures, 'Runtime account setup and cleanup failed.');`,
		);
		await run([seed]);
	}

	if (productionRls) {
		// A second database grants the shared fixture login access. Neither this app's
		// dedicated runtime nor its operations login may acquire those inherited rights.
		await withIsolatedPostgres(async (other) => {
			const clients: SQL[] = [];

			const errors: unknown[] = [];

			const connect = (raw: string) => {
				const url = new URL(raw);

				url.pathname = new URL(other.url).pathname;
				const client = new SQL({ ...postgresUrlOptions(url.href), max: 1 });

				clients.push(client);

				return client;
			};

			try {
				const admin = connect(other.url);

				const sharedUrl = process.env.RLS_TEST_DATABASE_URL ?? process.env.APP_DATABASE_URL;

				assert.ok(sharedUrl);
				const sharedRole = decodeURIComponent(new URL(sharedUrl).username);

				const quotedSharedRole = `"${sharedRole.replaceAll('"', '""')}"`;

				await admin.unsafe('CREATE TABLE runtime_isolation_probe (id INTEGER PRIMARY KEY)');
				await admin.unsafe('INSERT INTO runtime_isolation_probe VALUES (7)');
				await admin.unsafe(`GRANT USAGE ON SCHEMA public TO ${quotedSharedRole}`);
				await admin.unsafe(`GRANT SELECT ON runtime_isolation_probe TO ${quotedSharedRole}`);
				const sharedRows = await connect(sharedUrl).unsafe(
					'SELECT id FROM runtime_isolation_probe',
				);

				assert.deepEqual([...sharedRows], [{ id: 7 }]);

				for (const [url, bypass] of [
					[fixture.runtimeUrl, false],
					[operationsUrl, true],
				] as const) {
					const client = connect(url);

					const roles = await client.unsafe(
						`SELECT rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolbypassrls
							FROM pg_roles WHERE rolname = current_user`,
					);

					assert.deepEqual(
						[...roles],
						[
							{
								rolsuper: false,
								rolcreatedb: false,
								rolcreaterole: false,
								rolinherit: false,
								rolbypassrls: bypass,
							},
						],
					);
					const memberships = await client.unsafe(
						`SELECT 1 FROM pg_auth_members m
							JOIN pg_roles r ON r.oid IN (m.roleid, m.member)
							WHERE r.rolname = current_user`,
					);

					assert.deepEqual([...memberships], []);
					await assert.rejects(
						() => client.unsafe('SELECT id FROM runtime_isolation_probe'),
						(error: unknown) =>
							error !== null &&
							typeof error === 'object' &&
							(('errno' in error && error.errno === '42501') ||
								('code' in error && error.code === '42501')),
					);
				}
			} catch (error) {
				errors.push(error);
			}
			const closed = await Promise.allSettled(clients.map((client) => client.close()));

			errors.push(
				...closed.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
			);
			throwFailures(errors, 'Cross-database role isolation and cleanup failed.');
		}, 'runtime_role_isolation');
	}

	// Independent runtime inventory from the owned executable route map.
	// Keep the route baseline assertion separate from OpenAPI rendering below.
	assert.match(
		(await run([cli, 'help'], { env: { ...env, OTEL_SDK_DISABLED: 'true' } })).output,
		/Available commands/,
	);
	// A discovered application event listener resolves the event bus registered by the packed
	// root bundle: every boot below fails with SERVICE_GRAPH_MISSING_DEPENDENCY if the
	// bootstrap subpath and root carry different `bootstrap.events` tokens.
	await run([cli, 'make:listener', 'SendReceipt', '--event=order.placed']);
	assert.ok(await Bun.file(join(fixture.app, 'src/listeners/SendReceipt.ts')).exists());

	const probe = join(fixture.app, 'acceptance-routes.ts');

	await Bun.write(
		probe,
		`import assert from 'node:assert/strict';
import {bootstrapApp} from './src/bootstrap/createApp.ts';
import {compileRouteMap,getRouteInventory} from '@getstrata/bootstrap/routePlan';
import {CORE_TRACING_RUNTIME_TOKEN} from '@getstrata/core/contracts/serviceTokens';
import {createRequire} from 'node:module';
let app:Awaited<ReturnType<typeof bootstrapApp>>|undefined;const failures:unknown[]=[];
try{
  for(const mode of ['command',...(${productionRls} ? ['http' as const] : [])] as const){
    app=await bootstrapApp({migrate:false,mode});
    assert.equal(app.context.container.has(CORE_TRACING_RUNTIME_TOKEN),false);
    assert.ok(!Object.keys(createRequire(import.meta.url).cache).some(path=>path.includes('/@opentelemetry/')));
    if(mode==='http'){
      assert.equal('operations' in app,false,'HTTP boot must not expose command operations');
    }else{
      assert.ok(app.operations,'RLS command boot must expose explicit operations authority');
      const inventory=getRouteInventory(compileRouteMap(app.routes));
      const routes=inventory.filter(r=>!r.path.includes('*')).map(({method,path,implicitHead})=>({
        method,path:path.replace(/:([A-Za-z0-9_]+)/g,'{$1}'),implicitHead:implicitHead===true,
      }));
      await Bun.write('acceptance-routes.json',JSON.stringify(routes));
    }
    const stopped=await app.application.stop({reason:'runtime authority complete'});
    if(!stopped.successful)throw new Error('Runtime authority owner did not stop cleanly',{cause:stopped});
    app=undefined;
  }
}catch(error){failures.push(error);}
if(app)try{const stopped=await app.application.stop({reason:'runtime inventory complete'});if(!stopped.successful)throw new Error('Runtime inventory owner did not stop cleanly',{cause:stopped});}catch(error){failures.push(error);}
if(failures.length===1)throw failures[0];if(failures.length>1)throw new AggregateError(failures,'Runtime inventory and cleanup failed.');`,
	);
	await run([probe], { env: { ...env, OTEL_SDK_DISABLED: 'true' } });

	if (productionRls) {
		const data = join(fixture.app, 'acceptance-tenants.ts');

		await Bun.write(
			data,
			`import assert from 'node:assert/strict';
import {bootstrapApp} from './src/bootstrap/createApp.ts';
import DefaultRepository,{BaseRepository} from '@getstrata/core/database/baseRepository';
import {defineRepository} from '@getstrata/core/database/definitions';
import {defineTable} from '@getstrata/core/database/table';
import {PersistenceError} from '@getstrata/core/database/errors';
const tenants=defineRepository({name:'RuntimeAcceptanceTenant',table:defineTable<{id:number;slug:string},'id'>({name:'tenant',primaryKey:'id',columns:['id','slug']}),dependencies:[],create:binding=>new DefaultRepository(binding)});
let app:Awaited<ReturnType<typeof bootstrapApp>>|undefined;const failures:unknown[]=[];
// 42501 is PostgreSQL's insufficient_privilege SQLSTATE.
function nativeDdlDenial(error:unknown):boolean{
  if(error instanceof PersistenceError)return error.code==='DATABASE_OPERATION_FAILED'&&nativeDdlDenial(error.cause);
  if(error instanceof AggregateError)return error.errors.length>0&&error.errors.every(nativeDdlDenial);
  return error!==null&&typeof error==='object'&&(('errno' in error&&error.errno==='42501')||('code' in error&&error.code==='42501'));
}
try{
  app=await bootstrapApp({migrate:false,mode:'command',persistence:{repositories:[tenants]}});
  assert.equal(DefaultRepository,BaseRepository);
  const invoke=app.invoke;const envelope={kind:'command' as const,actor:{kind:'system' as const,policy:'fixture.runtime-data'}};
  await invoke(envelope,async({database})=>{const [identity]=await database.execute<{account:string}>({text:'SELECT current_user AS account',params:[]});assert.equal(identity?.account,${JSON.stringify(runtimeRole)});});
  await assert.rejects(()=>invoke(envelope,({database})=>database.execute({text:'CREATE TABLE q01_forbidden_ddl (id INTEGER)',params:[]})),nativeDdlDenial);
  await assert.rejects(()=>invoke(envelope,({database})=>database.connection('operations').execute({text:'SELECT current_user',params:[]})),(error:unknown)=>error instanceof PersistenceError&&error.code==='DATABASE_CONNECTION_UNKNOWN');
  const operations=app.operations;assert.ok(operations,'RLS command boot must expose explicit operations authority');
  await assert.rejects(()=>operations(envelope,({database})=>database.execute({text:'CREATE TABLE q01_forbidden_operations_ddl (id INTEGER)',params:[]})),nativeDdlDenial);
  await operations(envelope,async({database})=>{
    const [identity]=await database.execute<{account:string}>({text:'SELECT current_user AS account',params:[]});assert.equal(identity?.account,${JSON.stringify(operationsRole)});
    const repository=database.repository(tenants);const row=await repository.create({slug:'q01-other'});assert.equal(row.id,2);
    const durable=await repository.findById(row.id);assert.equal(durable?.id,2);assert.equal(durable?.slug,'q01-other');
  });
}catch(error){failures.push(error);}
if(app)try{const stopped=await app.application.stop({reason:'runtime tenant data complete'});if(!stopped.successful)throw new Error('Runtime data owner did not stop cleanly',{cause:stopped});}catch(error){failures.push(error);}
if(failures.length===1)throw failures[0];if(failures.length>1)throw new AggregateError(failures,'Runtime data and cleanup failed.');`,
		);
		await run([data]);
	}

	const baseline = JSON.parse(
		await readFile(join(repoRoot, 'tests/fixtures/generated-runtime-routes.json'), 'utf8'),
	);

	type RuntimeRoute = { method: string; path: string; implicitHead: boolean };

	const inventory: RuntimeRoute[] = JSON.parse(
		await readFile(join(fixture.app, 'acceptance-routes.json'), 'utf8'),
	);

	const operation = ({ method, path }: RuntimeRoute) => `${method} ${path}`;

	const routes = [...new Set(inventory.map(operation))].sort();

	assert.deepEqual(routes, baseline, 'Generated runtime lost or changed a preserved route.');

	if (checkOpenApi) {
		const specPath = join(fixture.app, 'docs/openapi.json');

		const unavailablePostgres = new URL(fixture.runtimeUrl);

		const unavailableOperations = new URL(operationsUrl);

		unavailablePostgres.port = '1';
		unavailableOperations.port = '1';
		const contractEnv = {
			...env,
			DATABASE_URL: unavailablePostgres.href,
			APP_DATABASE_URL: unavailablePostgres.href,
			OPERATIONS_DATABASE_URL: unavailableOperations.href,
			REDIS_URL: 'redis://127.0.0.1:1',
		};

		const missing = await run([cli, 'openapi:check'], { env: contractEnv, success: false });

		assert.equal(missing.code, 1);
		assert.match(missing.output, /docs\/openapi\.json is missing/);

		await run([cli, 'openapi:generate', '--sdk'], { env: contractEnv });
		await run(['fmt', '--no-script', '--check', 'docs/openapi.json'], { env: contractEnv });
		await run([cli, 'openapi:check', '--sdk'], {
			env: { ...contractEnv, APP_URL: 'https://other.example.test:8443' },
		});
		const snapshot = await readFile(join(repoRoot, 'docs/openapi.json'), 'utf8');

		const actual = await readFile(specPath, 'utf8');

		assert.equal(
			actual,
			snapshot,
			'Generated API-only OpenAPI differs from the committed snapshot.',
		);
		const sdkPath = join(fixture.app, 'sdk/typescript/client.ts');

		const sdk = await readFile(sdkPath, 'utf8');

		await run([cli, 'openapi:generate', '--sdk'], { env: contractEnv });
		assert.equal(await readFile(specPath, 'utf8'), actual);
		assert.equal(await readFile(sdkPath, 'utf8'), sdk);

		if (productionRls) {
			const listed = await run([cli, 'queue:failed']);

			assert.match(listed.output, /No failed jobs/);
			const unconfirmed = await run([cli, 'queue:flush-failed'], { success: false });

			assert.equal(unconfirmed.code, 1);
			assert.match(unconfirmed.output, /requires exactly one --force/);
			const flushed = await run([cli, 'queue:flush-failed', '--force']);

			assert.match(flushed.output, /Removed 0 failed job/);
			const retry = await run([cli, 'queue:retry', '999999'], { success: false });

			assert.equal(retry.code, 1);
			assert.match(retry.output, /not found/i);
		}

		await Bun.write(specPath, '{"openapi":"3.1.0"}');
		const drift = await run([cli, 'openapi:check'], { env: contractEnv, success: false });

		assert.equal(drift.code, 1);
		assert.match(drift.output, /OpenAPI spec drift detected/);
		await Bun.write(specPath, actual);
		await run([cli, 'openapi:check'], { env: contractEnv });
		const spec = JSON.parse(actual);

		for (const [path, method, required] of [
			['/api/v1/auth/email', 'patch', ['current_password', 'email']],
			['/api/v1/auth/password', 'patch', ['current_password', 'password']],
			['/api/v1/auth/credentials', 'post', []],
			['/api/v1/auth/confirm-password', 'post', ['password']],
			['/api/v1/auth/mfa', 'post', ['secret', 'proof', 'code']],
			['/api/v1/auth/mfa/management', 'post', ['action', 'code']],
			['/api/v1/workspace/memberships', 'post', ['action', 'userId']],
		] as const) {
			const body = spec.paths[path][method].requestBody;

			assert.equal(body.required, true, `${method.toUpperCase()} ${path} requires JSON`);

			const schema = body.content['application/json'].schema;

			const fields =
				schema.required ?? schema.allOf?.[0]?.required ?? schema.oneOf?.[0]?.required ?? [];

			assert.deepEqual(new Set(fields), new Set(required), `Required JSON fields for ${path}`);
		}

		for (const path of [
			'/api/v1/auth/logout',
			'/api/v1/auth/verify-email',
			'/api/v1/auth/verification-notification',
			'/api/v1/auth/workspace-invitation',
		]) {
			assert.equal(spec.paths[path].post.requestBody, undefined, `${path} accepts no JSON`);
		}

		assert.ok(spec.paths['/live'].get.responses['200'].content['text/plain']);
		assert.ok(spec.paths['/health'].get.responses['503'].content['text/plain']);
		assert.ok(spec.paths['/ready'].get.responses['503'].content['application/json']);
		assert.deepEqual(spec.paths['/metrics'].get.security, [{ metricsBearerAuth: [] }]);

		const login = spec.paths['/api/v1/auth/login']?.post;

		const scimUsers = spec.paths['/scim/v2/Users']?.get;

		assert.ok(login, 'OpenAPI must retain the JSON login operation.');
		assert.ok(spec.paths['/api/v1/auth/tokens']?.post, 'Explicit token issuance is missing.');
		assert.deepEqual(spec.servers, [{ url: '/', description: 'Strata API' }]);
		assert.ok(
			login.security.some((requirement: object) => Object.hasOwn(requirement, 'csrfHeader')),
		);
		assert.ok(login.requestBody.content['application/json'].schema.properties.email);
		assert.equal(spec.paths['/api/v1/auth/me']?.head, undefined);
		assert.ok(
			spec.paths['/api/v1/auth/me']?.get.responses['200'].content['application/json'].schema
				.properties.workspace,
		);
		assert.deepEqual(scimUsers?.security, [{ scimBearerAuth: [] }]);
		assert.ok(scimUsers.responses['401'], 'OpenAPI must describe an invalid SCIM credential.');
		const scimRecord = spec.paths['/scim/v2/Users/{id}'];

		assert.equal(scimRecord?.get.parameters[0]?.schema.format, 'uuid');
		assert.ok(
			scimRecord?.patch.requestBody.content['application/scim+json'].schema.properties.Operations,
		);
		assert.ok(scimRecord?.patch.responses['412']);
		assert.ok(scimRecord?.patch.responses['415']);
		assert.equal(scimRecord?.patch.responses['422'], undefined);

		// Resolve the candidate package installed into this fixture, not a monorepo alias.
		const require = createRequire(join(fixture.app, 'package.json'));

		const { renderTypeScriptSdk, resolveOpenApiConfig } = await import(
			require.resolve('@getstrata/core/openapi/generator')
		);

		const sdkConfig = resolveOpenApiConfig({ ...env, APP_SDK_CLASS: undefined });

		const sdkSnapshot = await readFile(join(repoRoot, 'sdk/typescript/client.ts'), 'utf8');

		assert.equal(
			renderTypeScriptSdk(spec, '/api', sdkConfig.sdkClassName),
			sdkSnapshot,
			'Generated API-only SDK differs from the committed snapshot.',
		);
		assert.equal(
			sdk,
			sdkSnapshot,
			'The CLI must emit the same SDK as the installed SDK generator.',
		);

		await Bun.write(sdkPath, '// stale SDK\n');
		const sdkDrift = await run([cli, 'openapi:check', '--sdk'], {
			env: contractEnv,
			success: false,
		});

		assert.equal(sdkDrift.code, 1);
		assert.match(sdkDrift.output, /sdk\/typescript\/client\.ts is missing or differs/);
		await Bun.write(sdkPath, sdk);
		await run([cli, 'openapi:check', '--sdk'], { env: contractEnv });

		const htmlPath =
			/^(?:\/$|\/login(?:\/|$)|\/register$|\/logout$|\/account\/|\/confirm-password$|\/forgot-password$|\/reset-password$|\/email\/|\/assets\/)/;

		const documentedOperations = Object.entries(spec.paths).flatMap(([path, operations]) => {
			assert.ok(!htmlPath.test(path), `HTML path leaked into OpenAPI: ${path}`);
			assert.ok(operations && typeof operations === 'object');

			return Object.keys(operations).map((method) => `${method.toUpperCase()} ${path}`);
		});

		const apiOperations = [
			...new Set(
				inventory
					.filter(({ path, implicitHead }) => !implicitHead && !htmlPath.test(path))
					.map(operation),
			),
		].sort();

		assert.deepEqual(
			documentedOperations.sort(),
			apiOperations,
			'OpenAPI must describe every non-HTML runtime operation except automatic HEAD routes.',
		);

		console.log(
			`Generated CLI OpenAPI passed (${documentedOperations.length} API operations, ${routes.length} preserved runtime operations, drift rejection).`,
		);
	}

	if (checkHttp) {
		server = Bun.spawn([process.execPath, cli, 'start'], {
			cwd: fixture.app,
			// Only this owned diagnostic fixture exposes dependency observations.
			env: { ...env, APP_DEBUG: 'true' },
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		});
		serverObservation = Promise.allSettled([
			server.exited,
			capture(server.stdout),
			capture(server.stderr),
		]);
		const deadline = Date.now() + 30000;

		let origin: string | undefined;

		while (Date.now() < deadline) {
			if (server.exitCode !== null) {
				throw new Error(
					`Generated CLI exited before admission (${server.exitCode}): ${diagnostic}`,
				);
			}

			const match = /^Listening on (127\.0\.0\.1:\d+) \(/m.exec(diagnostic);

			if (match) {
				origin = `http://${match[1]}`;
				break;
			}

			await Bun.sleep(25);
		}

		assert.ok(origin, `Generated CLI did not start: ${diagnostic}`);
		const liveness = await fetch(`${origin}/live`, { signal: AbortSignal.timeout(5000) });

		assert.equal(liveness.status, 200);
		assert.equal(await liveness.text(), 'ok');
		assert.equal(liveness.headers.get('cache-control'), 'no-store');
		const readiness = await fetch(`${origin}/ready`, { signal: AbortSignal.timeout(5000) });

		assert.equal(readiness.status, 200);
		const readinessBody: unknown = await readiness.json();

		assert.ok(readinessBody && typeof readinessBody === 'object' && 'checks' in readinessBody);
		assert.deepEqual(
			readinessBody.checks,
			{ database: 'ok', redis: 'ok', schema: 'ok' },
			'Readiness must observe PostgreSQL, Redis and the migrated schema.',
		);
		// Owned loopback transport sends the configured public virtual host. This
		// exercises production host selection; it does not qualify deployed TLS.
		const publicOrigin = productionRls ? new URL(env.APP_URL ?? '').origin : origin;

		const requestHost = productionRls ? new URL(publicOrigin).host : undefined;

		if (productionRls) {
			const unknownHost = await fetch(`${origin}/api/v1/auth/csrf`);

			assert.equal(unknownHost.status, 403);
			assert.deepEqual(await unknownHost.json(), { error: 'Tenant host not found.' });
		}

		const login = await fetch(`${origin}/login`, {
			headers: requestHost ? { host: requestHost } : {},
			signal: AbortSignal.timeout(5000),
		});

		assert.equal(login.status, 200);
		await login.text();
		const observed = await fetch(`${origin}/metrics`, {
			headers: { authorization: `Bearer ${env.METRICS_TOKEN}` },
			signal: AbortSignal.timeout(5000),
		});

		assert.equal(observed.status, 200);
		assert.equal(observed.headers.get('cache-control'), 'no-store');
		const metrics = await observed.text();

		assert.match(
			metrics,
			/^http_requests_total\{method="GET",path="\/login",status="200"\} 1$/m,
			'Installed HTTP middleware and exporter must share the real request counter.',
		);
		assert.match(
			metrics,
			/^http_request_duration_ms_count\{method="GET",path="\/login",status="200"\} 1$/m,
		);
		await run([
			'-e',
			`
import assert from 'node:assert/strict';
import * as root from '@getstrata/core';
import {PrometheusRegistry,HTTP_DURATION_BUCKETS_MS} from '@getstrata/core/metrics/prometheus';
import {createMetricsMiddleware} from '@getstrata/core/http/metricsMiddleware';
assert.equal('prometheusRegistry' in root,false);
assert.equal(root.PrometheusRegistry,PrometheusRegistry);
assert.equal(root.HTTP_DURATION_BUCKETS_MS,HTTP_DURATION_BUCKETS_MS);
const registry=new PrometheusRegistry();
await createMetricsMiddleware(registry)(new Request('http://localhost/fixture'),async()=>new Response('ok'));
assert.equal(registry.getHttpRequestSummary().totalRequests,1);
`,
		]);
		await verifyGeneratedAuthHttp(origin, credentialAttemptLimit, publicOrigin);

		if (productionRls) {
			await verifyGeneratedScimHttp(origin, requestHost);
		}

		console.log(
			'Generated HTTP cookie/token admission, CSRF, provider gates and credential-specific logout passed.',
		);

		if (productionRls) {
			console.log(
				'PostgreSQL RLS SCIM provisioning, list isolation and deletion passed (DML-only production runtime).',
			);
		}

		const smokeEnv = { ...env, BASE_URL: origin, APP_URL: origin, SMOKE_HOST: requestHost };

		await run([join(repoRoot, 'scripts/smoke-test.ts')], { cwd: repoRoot, env: smokeEnv });
		await run([join(repoRoot, 'scripts/smoke-webview.ts')], { cwd: repoRoot, env: smokeEnv });
		const denied = await fetch(`${origin}/metrics`, { signal: AbortSignal.timeout(5000) });

		await denied.text();
		assert.equal(denied.status, 404);
		console.log(
			'Generated CLI start, health/readiness, authenticated metrics, login and WebView smoke passed.',
		);
	}
} catch (error) {
	failures.push(error);
} finally {
	if (server) {
		try {
			if (server.exitCode === null) {
				server.kill('SIGTERM');
			}
		} catch (error) {
			failures.push(error);
		}
		const timer = setTimeout(() => {
			try {
				if (server?.exitCode === null) {
					server.kill('SIGKILL');
				}
			} catch (error) {
				failures.push(error);
			}
		}, 15000);

		try {
			if (!serverObservation) {
				failures.push(new Error('Generated server observation was not registered.'));
			}

			const results = await (serverObservation ?? Promise.allSettled([server.exited]));

			for (const result of results) {
				if (result.status === 'rejected') {
					failures.push(result.reason);
				}
			}

			const terminal = results[0];

			if (terminal?.status === 'fulfilled') {
				try {
					assert.equal(terminal.value, 0, `Generated CLI did not drain cleanly: ${diagnostic}`);
				} catch (error) {
					failures.push(error);
				}
			}
		} catch (error) {
			failures.push(error);
		} finally {
			clearTimeout(timer);
		}
	}

	try {
		await fixture.close();
	} catch (error) {
		failures.push(error);
	}
}
throwFailures(failures, 'Generated runtime verification and cleanup failed.');
