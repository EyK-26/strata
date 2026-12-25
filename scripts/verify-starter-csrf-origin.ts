/** Real generated/installed app behind an owned HTTPS edge; no application adapter.
 * No mail; the database is a throwaway
 * PostgreSQL fixture. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Subprocess } from 'bun';
import type { Browser } from 'playwright';

import { createChildSupervisor, throwFailures } from '../tests/helpers/childSupervisor';
import { encryptionKeyring } from '../tests/helpers/encryptionKeyring';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';

import { applicationSpecifier } from './generated-app.ts';
import { launchChromium } from './playwright-chromium';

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
	{
		parentDirectory: process.env.STARTER_JOURNEY_PARENT,
		runtimeRole: 'dedicated',
	},
);

type ProbeOutcome = { code: number; stdout: string; stderr: string };

type ProbeChild = {
	process: Subprocess<'ignore', 'pipe', 'pipe'>;
	settled: Promise<PromiseSettledResult<number | string>[]>;
	joined: boolean;
};

const children: ProbeChild[] = [];

let browser: Browser | undefined;

let browserContext: Awaited<ReturnType<NonNullable<typeof browser>['newContext']>> | undefined;

const failures: unknown[] = [];

let result: Record<string, unknown> | undefined;

const supervisor = createChildSupervisor({
	interruption: 'CSRF browser qualification interrupted by SIGTERM',
	failures,
});

function observeChild(process: ProbeChild['process']): ProbeChild {
	// Observe all streams immediately, including synchronous read failures, and
	// never finish observation before the actual process has exited.
	const owner: ProbeChild = {
		process,
		joined: false,
		settled: Promise.allSettled([
			process.exited,
			Promise.resolve().then(() => new Response(process.stdout).text()),
			Promise.resolve().then(() => new Response(process.stderr).text()),
		]),
	};

	children.push(owner);

	return owner;
}

async function joinChild(
	owner: ProbeChild,
	close: 'ipc' | 'terminate' | 'exit',
): Promise<ProbeOutcome> {
	const errors: unknown[] = [];

	const timeout = new Error('Generated probe did not settle within its bounded shutdown window.');

	let expired = false;

	const soft = setTimeout(() => {
		expired = true;
		try {
			owner.process.kill('SIGTERM');
		} catch (error) {
			errors.push(error);
		}
	}, 30000);

	const hard = setTimeout(() => {
		try {
			owner.process.kill('SIGKILL');
		} catch (error) {
			errors.push(error);
		}
	}, 35000);

	let settled: Awaited<ProbeChild['settled']>;

	try {
		if (owner.process.exitCode === null) {
			try {
				if (close === 'ipc') {
					owner.process.send('close');
				} else if (close === 'terminate') {
					owner.process.kill('SIGTERM');
				}
			} catch (error) {
				errors.push(error);
				try {
					owner.process.kill('SIGTERM');
				} catch (killError) {
					errors.push(killError);
				}
			}
		}

		settled = await owner.settled;
		owner.joined = true;
	} finally {
		clearTimeout(soft);
		clearTimeout(hard);
	}

	if (expired) {
		errors.push(timeout);
	}

	errors.push(...settled.flatMap((item) => (item.status === 'rejected' ? [item.reason] : [])));
	throwFailures(errors, 'Generated probe process/streams/shutdown failed.');
	const [code, stdout, stderr] = settled.map((item) => {
		assert.equal(item.status, 'fulfilled');

		return item.value;
	});

	assert.ok(typeof code === 'number');
	assert.ok(typeof stdout === 'string');
	assert.ok(typeof stderr === 'string');

	return { code, stdout, stderr };
}

const ownedFetch = supervisor.fetch;

try {
	const module = join(fixture.app, 'src/modules/proxy-form');

	await mkdir(module, { recursive: true });
	await writeFile(
		join(module, 'index.ts'),
		`import type { AppModule } from '@getstrata/bootstrap/contracts';
import {defineRoutes,match,type Context,type ModuleServices} from '@getstrata/bootstrap/routes';
import {resolveCsrfTokenForRequest} from '@getstrata/core/http/csrfToken';
import {accountsOf} from '@getstrata/bootstrap/application';import definition from '${applicationSpecifier('src/modules/target')}';const {accountServices}=accountsOf(definition);
class ProxyForm {
 private readonly csrf;
 constructor(services: ModuleServices){this.csrf=services.resolve(accountServices).csrf!;}
 async handle({request,params}: Context){
  if(request.method==='GET')return new Response('<form method="post"><input name="_token" value="'+resolveCsrfTokenForRequest(request,this.csrf)+'"><input name="email" value="invalid"><button>Submit</button></form>',{headers:{'Content-Type':'text/html; charset=utf-8'}});
  const body=await request.formData();return Response.json({email:body.get('email'),id:params.id,protocol:new URL(request.url).protocol,origin:request.headers.get('origin')},{status:422});
 }
}
const app: AppModule={name:'proxy-form',webRoutes:defineRoutes({form:match(['GET','POST'],'/proxy-form/:id',[ProxyForm,'handle'])})};export default app;
`,
	);
	const key = join(fixture.app, 'fixture-key.pem');

	const cert = join(fixture.app, 'fixture-cert.pem');

	const certificate = Bun.spawnSync(
		[
			'openssl',
			'req',
			'-x509',
			'-newkey',
			'rsa:2048',
			'-nodes',
			'-days',
			'1',
			'-keyout',
			key,
			'-out',
			cert,
			'-subj',
			'/CN=127.0.0.1',
			'-addext',
			'subjectAltName=IP:127.0.0.1,DNS:forms.localhost',
		],
		{ stdout: 'pipe', stderr: 'pipe' },
	);

	assert.equal(certificate.exitCode, 0, 'Generate owned TLS certificate.');
	const ca = await readFile(cert, 'utf8');

	const probe = join(fixture.app, 'proxy-origin-probe.ts');

	await writeFile(
		probe,
		`import assert from 'node:assert/strict';
import {bootApplication} from '@getstrata/bootstrap/application';import definition from '${applicationSpecifier()}';
let server: Awaited<ReturnType<typeof bootApplication<'http'>>>['server'];
let application: Awaited<ReturnType<typeof bootApplication<'http'>>>['application']|undefined;
let edge: ReturnType<typeof Bun.serve>|undefined;
const failures: unknown[]=[];
let primaryCount=0;
let requested=false, signalled=false, admitted=false;
let notifyClose:()=>void=()=>{};
const closeRequested=new Promise<void>(resolve=>{notifyClose=resolve});
const requestClose=()=>{requested=true;notifyClose()};
const terminate=()=>{signalled=true;process.exitCode=143;requestClose()};
const message=(value:unknown)=>{if(value==='close')requestClose()};
process.once('SIGTERM',terminate);process.on('message',message);
try{
 edge=Bun.serve({hostname:'127.0.0.1',port:0,tls:{key:Bun.file('./fixture-key.pem'),cert:Bun.file('./fixture-cert.pem')},async fetch(request){
  if(!server)return new Response('starting',{status:503});
  const headers=new Headers(request.headers);headers.delete('content-length');headers.delete('forwarded');
  headers.set('x-forwarded-proto','https');headers.set('x-forwarded-host',headers.get('host')??'');headers.set('x-forwarded-for','127.0.0.1');
  let url:URL;try{url=new URL(request.url)}catch{return new Response('invalid authority',{status:400})}
  return fetch(new URL(url.pathname+url.search,server.url),{method:request.method,headers,...(request.method==='POST'?{body:await request.arrayBuffer()}:{}),redirect:'manual',signal:AbortSignal.timeout(10000)});
 }});
 const publicOrigin='https://forms.localhost:'+edge.port;
 process.env.APP_URL=publicOrigin;process.env.CSRF_TARGET_ORIGIN=process.env.INVALID_CSRF_TARGET??publicOrigin;
 const app=await bootApplication(definition, {migrate:false,mode:'http',server:{port:0,native:{hostname:'127.0.0.1'}},onConstructed:owner=>{application=owner;return undefined}});
 // Early construction also retains the owner if startup rejects.
 const constructed=application;application=app.application;server=app.server;
 assert.equal(constructed,application,'Returned boot must retain the early constructed owner');
 assert.ok(server);
 if(!requested){
  process.send?.({edge:edge.url.origin,backend:server.url.origin,publicOrigin});
  admitted=true;
 }
 await closeRequested;
 if(signalled)throw new Error('Generated probe interrupted by SIGTERM');
 if(!admitted)throw new Error('Generated probe closed before readiness');
}catch(error){failures.push(error);primaryCount=failures.length}
finally{
 try{await edge?.stop(true)}catch(error){failures.push(error)}
 try{
  if(application){const stopped=await application.stop({reason:'CSRF browser probe complete'});if(!stopped.successful)throw new Error('Generated probe application cleanup was not confirmed',{cause:stopped})}
 }catch(error){failures.push(error)}
 process.removeListener('SIGTERM',terminate);process.removeListener('message',message);
 try{if(process.connected)process.disconnect()}catch(error){failures.push(error)}
}
console.log(JSON.stringify({probeCleanupConfirmed:failures.length===primaryCount,ownerObserved:application!==undefined,admitted,signalled}));
if(signalled){
 if(failures.length===1)console.error(failures[0]);
 if(failures.length>1)console.error(new AggregateError(failures,'Generated probe startup/work/cleanup failed'));
 process.exitCode=143;
}else{
 if(failures.length===1)throw failures[0];
 if(failures.length>1)throw new AggregateError(failures,'Generated probe startup/work/cleanup failed');
 assert.ok(admitted,'Successful close requires actual admission');
}
`,
	);
	const env = {
		PATH: process.env.PATH ?? '',
		HOME: process.env.HOME ?? '',
		APP_ENV: 'production',
		APP_DEBUG: 'false',
		DATABASE_URL: fixture.runtimeUrl,
		KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
		FEATURE_FIELD_ENCRYPTION: 'false',
		APP_DATABASE_URL: fixture.runtimeUrl,
		SESSION_SECRET: crypto.randomUUID() + crypto.randomUUID(),
		AUTH_DEV_HEADERS: 'false',
		TENANT_DEV_HEADERS: 'false',
		TENANCY_DRIVER: 'none',
		FRONTEND_MODE: 'react',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		STORAGE_DRIVER: 'local',
		MAIL_DRIVER: 'log',
		MAIL_ALLOW_LOG_IN_PRODUCTION: 'true',
		TOKEN_HASH_PEPPER: crypto.randomUUID() + crypto.randomUUID(),
		REDIS_URL: '',
		OTEL_SDK_DISABLED: 'true',
		APP_KEY_PREFIX: 'proxy-consumer',
	};

	const typecheck = Bun.spawnSync([process.execPath, 'run', 'check'], {
		cwd: fixture.app,
		env,
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 60000,
	});

	assert.equal(
		typecheck.exitCode,
		0,
		`Generated app typecheck: ${typecheck.stdout.toString()}${typecheck.stderr.toString()}`,
	);
	type Ready = { edge: string; backend: string; publicOrigin: string };

	let notifyReady: (value: Ready) => void = () => {};

	const ready = new Promise<Ready>((resolve) => {
		notifyReady = resolve;
	});

	supervisor.signal.throwIfAborted();
	const child = observeChild(
		Bun.spawn([process.execPath, probe], {
			cwd: fixture.app,
			env,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			ipc(message) {
				if (
					message &&
					typeof message === 'object' &&
					'edge' in message &&
					'backend' in message &&
					'publicOrigin' in message
				) {
					notifyReady(message as Ready);
				}
			},
		}),
	);

	let rejectInterrupted: (reason: unknown) => void = () => {};

	const aborted = new Promise<never>((_resolve, reject) => {
		rejectInterrupted = reject;
	});

	const interruptReady = () => rejectInterrupted(supervisor.interruption);

	supervisor.signal.addEventListener('abort', interruptReady, { once: true });
	let rejectTimeout: (reason: unknown) => void = () => {};

	const expired = new Promise<never>((_resolve, reject) => {
		rejectTimeout = reject;
	});

	const timeout = setTimeout(
		() => rejectTimeout(new Error('Generated probe readiness timed out.')),
		30000,
	);

	let endpoints: Ready;

	try {
		endpoints = await Promise.race([
			ready,
			aborted,
			expired,
			child.settled.then((settled) => {
				const reasons = settled.flatMap((item) =>
					item.status === 'rejected' ? [item.reason] : [],
				);

				const stderr = settled[2];

				reasons.unshift(
					new Error(
						`Generated probe exited before ready: ${stderr?.status === 'fulfilled' ? stderr.value : 'stderr unavailable'}`,
					),
				);
				throwFailures(
					reasons,
					'Generated probe exited before readiness and stream observation failed.',
				);
				throw new Error('Unreachable readiness result');
			}),
		]);
		supervisor.signal.throwIfAborted();
	} finally {
		clearTimeout(timeout);
		supervisor.signal.removeEventListener('abort', interruptReady);
	}
	const host = new URL(endpoints.publicOrigin).host;

	const formPath = '/proxy-form/na%C3%AFve';

	const get = await ownedFetch(endpoints.edge + formPath, { tls: { ca }, headers: { Host: host } });

	assert.equal(get.status, 200);
	const html = await get.text();

	const token = html.match(/name="_token" value="([^"]+)"/)?.[1];

	assert.ok(token);
	const setCookie = get.headers.getSetCookie();

	assert.equal(setCookie.length, 1);
	assert.match(setCookie[0] ?? '', /; Secure/);
	const cookie = setCookie.map((value) => value.split(';')[0]).join('; ');

	const post = (
		origin: string | null,
		submitted: string | null,
		override: Record<string, string> = {},
	) => {
		const headers = new Headers({ Host: host, Cookie: cookie, ...override });

		if (origin !== null) {
			headers.set('Origin', origin);
		}

		return ownedFetch(endpoints.edge + formPath, {
			method: 'POST',
			tls: { ca },
			headers,
			body: new URLSearchParams({
				email: 'invalid',
				...(submitted !== null ? { _token: submitted } : {}),
			}),
		});
	};

	const submitted = await post(endpoints.publicOrigin, token);

	assert.equal(submitted.status, 422);
	assert.deepEqual(await submitted.json(), {
		email: 'invalid',
		id: 'naïve',
		protocol: 'http:',
		origin: endpoints.publicOrigin,
	});
	for (const [origin, submittedToken] of [
		[endpoints.publicOrigin, null],
		[endpoints.publicOrigin, 'invalid'],
		['https://evil.example.test', token],
		[null, token],
		['null', token],
		[`${endpoints.publicOrigin}/path`, token],
	] as const) {
		assert.equal((await post(origin, submittedToken)).status, 403);
	}

	const unknown = await ownedFetch(endpoints.edge + formPath, {
		tls: { ca },
		headers: { Host: 'evil.example.test' },
	});

	assert.equal(unknown.status, 403);
	assert.equal(unknown.headers.getSetCookie().length, 0);
	const direct = await ownedFetch(endpoints.backend + formPath, {
		method: 'POST',
		headers: {
			Cookie: cookie,
			Origin: endpoints.publicOrigin,
			'X-Forwarded-Proto': 'https',
			'X-Forwarded-Host': host,
		},
		body: new URLSearchParams({ _token: token, email: 'invalid' }),
	});

	assert.equal(direct.status, 403);

	// Comma authorities have a parseable URL and fail the explicit Host policy.
	// Bun exposes a relative URL for userinfo-style wire Host; native admission must reject it.
	const malformedWireStatuses: number[] = [];

	for (const host of ['forms.localhost,evil.example.test', 'user@forms.localhost']) {
		const rejected = await ownedFetch(endpoints.backend + formPath, { headers: { Host: host } });

		malformedWireStatuses.push(rejected.status);
		assert.equal(rejected.headers.getSetCookie().length, 0);
	}

	assert.deepEqual(malformedWireStatuses, [403, 400]);

	browser = await launchChromium();
	browserContext = await browser.newContext({ ignoreHTTPSErrors: true });
	{
		const page = await browserContext.newPage();

		assert.equal((await page.goto(endpoints.publicOrigin + formPath))?.status(), 200);
		const cookies = await browserContext.cookies(endpoints.publicOrigin);

		assert.equal(cookies.length, 1);
		assert.equal(cookies[0]?.secure, true);
		assert.equal(cookies[0]?.httpOnly, true);
		const actions = await Promise.allSettled([
			page.waitForResponse((response) => response.request().method() === 'POST'),
			page.getByRole('button', { name: 'Submit' }).click(),
		] as const);

		throwFailures(
			actions.flatMap((action) => (action.status === 'rejected' ? [action.reason] : [])),
			'Browser response/click failed.',
		);
		const responseResult = actions[0];

		assert.equal(responseResult.status, 'fulfilled');
		const response = responseResult.value;

		assert.equal(response.status(), 422);
		assert.equal((await response.json()).protocol, 'http:');
	}
	await browserContext.close();
	browserContext = undefined;
	await browser.close();
	browser = undefined;
	const closed = await joinChild(child, 'ipc');

	assert.equal(closed.code, 0, `Generated probe close: ${closed.stdout}${closed.stderr}`);
	supervisor.signal.throwIfAborted();
	const invalid = observeChild(
		Bun.spawn([process.execPath, probe], {
			cwd: fixture.app,
			env: { ...env, INVALID_CSRF_TARGET: 'https://forms.localhost/path' },
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		}),
	);

	const {
		stdout: invalidOut,
		stderr: invalidError,
		code: invalidCode,
	} = await joinChild(invalid, 'exit');

	assert.notEqual(invalidCode, 0);
	assert.match(invalidOut + invalidError, /CSRF targetOrigin must be/);
	assert.match(
		invalidOut,
		/"probeCleanupConfirmed":true/,
		'Expected config refusal must also confirm cleanup.',
	);
	assert.match(invalidOut, /"admitted":false/, 'Invalid target must fail before admission.');
	assert.match(
		invalidOut,
		/"ownerObserved":true/,
		'Invalid startup must observe the constructed application owner.',
	);
	result = {
		generatedProvider: true,
		adapter: false,
		browser: 422,
		validForm: 422,
		securityControls: true,
		nativeParams: true,
		invalidStartupRefused: true,
		malformedHostControls: true,
	};
} catch (error) {
	failures.push(error);
} finally {
	try {
		await browserContext?.close();
	} catch (error) {
		failures.push(error);
	}
	try {
		await browser?.close();
	} catch (error) {
		failures.push(error);
	}
	for (const owner of children) {
		if (!owner.joined) {
			try {
				const outcome = await joinChild(owner, 'terminate');

				if (outcome.code !== 143 || !outcome.stdout.includes('"probeCleanupConfirmed":true')) {
					failures.push(
						new Error(
							`Generated probe emergency cleanup exited ${outcome.code}: ${outcome.stdout}${outcome.stderr}`,
						),
					);
				}
			} catch (error) {
				failures.push(error);
			}
		}
	}

	try {
		await fixture.close();
	} catch (error) {
		failures.push(error);
	}
	supervisor.release();
}
throwFailures(failures, 'CSRF browser qualification and owned cleanup failed.');
assert.ok(result);
console.log(JSON.stringify(result));
