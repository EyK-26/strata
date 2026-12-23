/** Real installed make:module, OpenAPI and HTTP admission; no scaffold/guard replacements. */
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { RedisClient } from 'bun';

import {
	availablePort,
	createChildSupervisor,
	type ObservedChild,
	throwFailures,
} from '../tests/helpers/childSupervisor';
import {
	allowRolePolicy,
	grantModuleAbilitiesToMembers,
} from '../tests/helpers/generatedModuleAbilities';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';
import { csrfCookieValue, jsonCsrfHeaders, mergeCookies } from '../tests/helpers/jsonCsrf';

const auth = process.argv.find((arg) => arg.startsWith('--auth='))?.slice(7) ?? 'cookie';

assert.ok(['cookie', 'token', 'cookie-token'].includes(auth));
const redisServices = process.argv.includes('--redis');

const publishedVersion = process.argv.find((arg) => arg.startsWith('--published='))?.slice(12);

const dev = process.argv.includes('--dev');

const withWeb = process.argv.includes('--with-web');

const cachedJson = process.argv.includes('--cached-json');

assert.ok(!cachedJson || withWeb, 'Cache context qualification needs both API and web builders.');
const apiPrefix =
	process.argv.find((arg) => arg.startsWith('--api-prefix='))?.slice(13) ?? '/api/v1';

const apiBase = `${apiPrefix}/targets`;

const crud = process.argv.includes('--crud');

const frontend = auth === 'token' ? 'api' : 'react';

const listGrantOnly = process.argv.includes('--list-grant-only');

const configured = (withWeb || crud) && !process.argv.includes('--untouched') && !listGrantOnly;

const cookieAuth = auth === 'cookie';

const cookieCrud = crud && cookieAuth;

const tokenCrud = crud && !cookieCrud;

assert.ok(
	!crud || configured,
	'Scoped CRUD uses a session or an issued opaque fixture token and an app-owned module schema.',
);
const fixture = await createGeneratedSecurityApp(
	'none',
	[
		`--frontend=${frontend}`,
		`--auth=${auth}`,
		'--tenancy=none',
		`--cache=${redisServices ? 'redis' : 'array'}`,
		`--queue=${redisServices ? 'redis' : 'sync'}`,
		'--mail=smtp',
		'--mfa',
		'--email-verification',
		'--no-scim',
		'--no-metrics',
		'--no-docker',
	],
	{ publishedVersion, parentDirectory: process.env.STARTER_JOURNEY_PARENT },
);

let origin = '';

const cli = join(fixture.app, 'node_modules/@getstrata/cli/cli.ts');

const env = {
	...Object.fromEntries(
		Object.entries(process.env).filter(([key]) =>
			['PATH', 'HOME', 'TMPDIR', 'USER', 'SHELL', 'REDIS_URL'].includes(key),
		),
	),
	REDIS_URL: process.env.REDIS_URL,
	DATABASE_URL: fixture.runtimeUrl,
	APP_DATABASE_URL: fixture.runtimeUrl,
	MIGRATION_DATABASE_URL: '',
	APP_ENV: 'local',
	APP_DEBUG: process.argv.includes('--diagnostic') ? 'true' : 'false',
	APP_URL: origin,
	PORT: '0',
	HOST: '127.0.0.1',
	API_PREFIX: apiPrefix,
	FRONTEND_MODE: frontend,
	TENANCY_DRIVER: 'none',
	APP_KEY_PREFIX: `module_${crypto.randomUUID()}`,
	AUTH_DEV_HEADERS: 'false',
	TENANT_DEV_HEADERS: 'false',
	FEATURE_MFA: 'true',
	FEATURE_EMAIL_VERIFICATION: 'true',
	FEATURE_API_TOKENS: 'true',
	FEATURE_SCIM: 'false',
	FEATURE_SAML: 'false',
	FEATURE_OAUTH: 'false',
	SESSION_SECRET: 'owned-module-session-secret-at-least-32-characters',
	TOKEN_HASH_PEPPER: 'owned-module-pepper',
	KMS_ENCRYPTION_KEYRING: JSON.stringify({
		version: 2,
		activeKeyId: 'fixture',
		encryptionKeys: { fixture: 'a'.repeat(64) },
		lookupKey: Buffer.alloc(32, 241).toString('hex'),
	}),
	CACHE_DRIVER: redisServices ? 'redis' : 'array',
	QUEUE_DRIVER: redisServices ? 'redis' : 'sync',
	MAIL_DRIVER: 'smtp',
	MAIL_HOST: '127.0.0.1',
	MAIL_PORT: '1025',
	MAIL_SECURE: 'false',
	MAIL_ALLOW_INSECURE_LOCAL: 'true',
	OTEL_SDK_DISABLED: 'true',
	...(cachedJson ? { FEATURE_ETAG: 'true' } : {}),
};

const failures: unknown[] = [];

const supervisor = createChildSupervisor({
	interruption: 'Installed module verification interrupted by SIGTERM.',
	failures,
});

const request = supervisor.fetch;

let server: ObservedChild | undefined, worker: ObservedChild | undefined;

let redis: RedisClient | undefined;

let redisPrefixClaimed = false;

let redisBefore: string[] = [];

let redisReceipt:
	{ prefix: string; before: string[]; removed: string[]; after: string[] } | undefined;

const ownedRedisPrefix = env.APP_KEY_PREFIX;

async function run(args: string[], extra: Record<string, string | undefined> = {}): Promise<void> {
	await supervisor.run([process.execPath, ...args], {
		cwd: fixture.app,
		env: { ...env, ...extra },
		expectCode: 0,
		exitMessage: (output) => `Installed child ${args[0]} failed:\n${output}`,
		failure: 'Installed module child exit/output collection failed.',
	});
}

async function command(args: string[], migration = false): Promise<void> {
	await run(
		[cli, ...args],
		migration
			? {
					MIGRATION_DATABASE_URL: fixture.migrationUrl,
				}
			: {},
	);
}

async function stopChild(owner: ObservedChild | undefined, label: string): Promise<void> {
	if (!owner) {
		return;
	}

	const { errors, terminal, forced } = await supervisor.stop(owner);

	failures.push(...errors);

	if (terminal?.status === 'fulfilled') {
		try {
			assert.equal(forced, false, `${label} must stop after SIGTERM.`);
			assert.equal(terminal.value, 0, `${label} must drain and exit successfully.`);
		} catch (error) {
			failures.push(error);
		}
	}
}

async function redisKeys(): Promise<string[]> {
	const client = redis;

	assert.ok(client);
	const keys = new Set<string>();

	let cursor = '0';

	do {
		const page = await client.send('SCAN', [
			cursor,
			'MATCH',
			`${ownedRedisPrefix}:*`,
			'COUNT',
			'100',
		]);

		assert.ok(
			Array.isArray(page) &&
				page.length === 2 &&
				typeof page[0] === 'string' &&
				Array.isArray(page[1]),
		);
		cursor = page[0];
		for (const key of page[1]) {
			assert.ok(typeof key === 'string' && key.startsWith(`${ownedRedisPrefix}:`));
			keys.add(key);
		}
	} while (cursor !== '0');

	return [...keys].sort();
}

try {
	supervisor.check();
	const port = await availablePort();

	origin = `http://127.0.0.1:${port}`;
	env.APP_URL = origin;
	env.PORT = String(port);

	if (redisServices) {
		assert.match(ownedRedisPrefix, /^module_[a-f0-9-]+$/);
		assert.ok(
			env.REDIS_URL?.trim(),
			'Redis module profiles require explicit owned Redis infrastructure.',
		);
		redis = new RedisClient(env.REDIS_URL, {
			autoReconnect: false,
			maxRetries: 0,
			connectionTimeout: 5000,
		});
		const before = await redisKeys();

		assert.deepEqual(before, [], 'A newly owned UUID prefix must be empty before boot.');
		redisBefore = before;
		redisPrefixClaimed = true;
	}

	await writeFile(
		join(fixture.app, '.env'),
		(await readFile(join(fixture.app, '.env.example'), 'utf8')).replace(
			/^MIGRATION_DATABASE_URL=.*$/gm,
			'MIGRATION_DATABASE_URL=',
		),
	);
	// The module registers its own model and grants its own abilities: the application's model
	// registry and auth composition stay as generated through the whole run.
	const centralFiles = ['src/models/register.ts', 'src/bootstrap/createApp.ts'].map((path) =>
		join(fixture.app, path),
	);

	const centralBefore = await Promise.all(centralFiles.map((path) => readFile(path, 'utf8')));

	await command(['make:module', 'target', ...(withWeb ? ['--with-web'] : [])]);

	if (process.argv.includes('--typed-handlers')) {
		await writeFile(
			join(fixture.app, 'src/modules/target/qualification.contract.ts'),
			await readFile(
				new URL('../tests/fixtures/generated-module-handlers.ts.template', import.meta.url),
				'utf8',
			),
		);
	}

	if (withWeb || crud) {
		const directory = join(fixture.app, 'src/db/migrations');

		const file = (await readdir(directory)).find((name) => name.endsWith('_create_targets.ts'));

		assert.ok(file, "The installed CLI must generate the module's migration.");
		assert.match(await readFile(join(directory, file), 'utf8'), /schema\.create\("targets"/);
	}

	if (cachedJson) {
		const directory = join(fixture.app, 'src/modules/qualification-cache');

		await mkdir(directory);
		await writeFile(
			join(directory, 'index.ts'),
			await readFile(
				new URL('../tests/fixtures/moduleCachedJson.ts.template', import.meta.url),
				'utf8',
			),
		);
	}

	if (listGrantOnly) {
		// This identity has the list ability. Collection routes must still consult the untouched policy.
		await grantModuleAbilitiesToMembers(fixture.app, 'target', ['targets:list']);
	}

	if (configured) {
		await allowRolePolicy(fixture.app, 'Target', 'member');
		await grantModuleAbilitiesToMembers(fixture.app, 'target', [
			'targets:list',
			...(crud ? ['targets:view', 'targets:create', 'targets:update', 'targets:delete'] : []),
		]);
	}

	assert.deepEqual(
		await Promise.all(centralFiles.map((path) => readFile(path, 'utf8'))),
		centralBefore,
		'A generated module needs no edit to the model registry or the auth composition.',
	);

	await command(['migrate', '--seed'], true);
	await run(['run', 'check']);
	// Boot actual route discovery after scaffolding, not just a compilation or
	// pre-scaffold server. This must work even without opaque-token auth.
	await command(['openapi:generate']);
	await command(['openapi:check']);
	const spec = JSON.parse(await readFile(join(fixture.app, 'docs/openapi.json'), 'utf8'));

	const collection = spec.paths[apiBase];

	const record = spec.paths[`${apiBase}/{id}`];

	assert.equal(
		collection.get.parameters.find((parameter: { name: string }) => parameter.name === 'per_page')
			?.schema.maximum,
		100,
	);
	assert.ok(collection.get.responses['200'].content['application/json'].schema.properties.meta);
	assert.ok(
		collection.post.requestBody.content['application/json'].schema.required.includes('name'),
	);
	assert.ok(collection.post.responses['201'].content['application/json'].schema.properties.id);
	assert.equal(
		record.patch.parameters.find((parameter: { name: string }) => parameter.name === 'id')?.schema
			.type,
		'integer',
	);
	assert.ok(record.patch.responses['404']);
	assert.ok(record.patch.responses['412']);
	assert.ok(record.delete.responses['204']);
	assert.equal(record.head, undefined);
	assert.equal(spec.paths['/login'], undefined);

	if (withWeb) {
		assert.equal(
			spec.paths['/targets'],
			undefined,
			'HTML collection must be absent from API-only OpenAPI.',
		);
	}

	supervisor.check();
	const httpOwner = supervisor.observe(
		Bun.spawn([process.execPath, cli, dev ? 'dev' : 'start'], {
			cwd: fixture.app,
			// Local start/dev owns schema setup before runtime; its runtime URLs stay restricted.
			env: { ...env, MIGRATION_DATABASE_URL: fixture.migrationUrl },
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		}),
	);

	server = httpOwner;
	let ready = false;

	let health = 'No HTTP response';

	for (let i = 0; i < 100; i++) {
		try {
			const response = await request(`${origin}/health`, { signal: AbortSignal.timeout(1000) });

			ready = response.ok;
			health = `${response.status}: ${await response.text()}`;
		} catch (error) {
			health = error instanceof Error ? error.message : String(error);
		}

		if (ready || httpOwner.child.exitCode !== null) {
			break;
		}

		await Bun.sleep(100);
	}

	assert.ok(
		ready,
		`Scaffolded ${auth} app must boot (${health}; readiness ${await request(`${origin}/ready`).then(
			(response) => response.text(),
			() => 'unavailable',
		)}):\n${httpOwner.output}\n${httpOwner.error}`,
	);
	const jsonHeaders = { 'content-type': 'application/json' };

	const guestCsrf = auth === 'token' ? undefined : await jsonCsrfHeaders(origin);

	if (!guestCsrf) {
		const response = await request(`${origin}/api/v1/auth/csrf`);

		assert.equal(response.status, 404, await response.text());
	}

	async function mutate(headers: Record<string, string>, expected: number) {
		for (const [method, path] of [
			['POST', apiBase],
			['PATCH', `${apiBase}/1`],
			['DELETE', `${apiBase}/1`],
		]) {
			const response = await request(origin + path, {
				method,
				headers: { ...jsonHeaders, ...headers },
				body: JSON.stringify({ name: 'Not admitted' }),
				redirect: 'manual',
				signal: AbortSignal.timeout(5000),
			});

			assert.equal(
				response.status,
				expected,
				`${auth} ${method} ${path}: ${await response.text()}`,
			);
		}
	}

	await mutate(guestCsrf?.headers ?? {}, 401);

	if (crud && redisServices) {
		supervisor.check();
		worker = supervisor.observe(
			Bun.spawn([process.execPath, cli, 'queue:work'], {
				cwd: fixture.app,
				env,
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
			}),
		);
	}

	let identity: Record<string, string>;

	let writeHeaders: Record<string, string> = jsonHeaders;

	let issuedToken: string | undefined;

	{
		const loginPath = cookieAuth
			? '/login'
			: auth === 'cookie-token'
				? '/api/v1/auth/tokens'
				: '/api/v1/auth/login';

		const credentials = { email: 'demo@example.com', password: 'StrataDemo!ChangeMe' };

		if (cookieAuth) {
			assert.ok(guestCsrf, 'Cookie login requires the guest CSRF token.');
		}

		const login = await request(origin + loginPath, {
			method: 'POST',
			headers: {
				...guestCsrf?.headers,
				'content-type': cookieAuth ? 'application/x-www-form-urlencoded' : 'application/json',
			},
			body:
				cookieAuth && guestCsrf
					? new URLSearchParams({ _token: guestCsrf.token, ...credentials })
					: JSON.stringify({
							...credentials,
							...(listGrantOnly
								? { abilities: ['targets:list'] }
								: crud
									? {
											abilities: [
												'targets:list',
												'targets:view',
												'targets:create',
												'targets:update',
												'targets:delete',
											],
										}
									: {}),
						}),
			redirect: 'manual',
		});

		assert.equal(login.status, cookieAuth ? 302 : 200, await login.clone().text());

		if (cookieAuth) {
			assert.ok(guestCsrf);
			const cookie = mergeCookies(login, guestCsrf.cookie);

			const token = csrfCookieValue(cookie);

			assert.ok(token, 'The authenticated cookie jar must contain a CSRF token.');
			assert.notEqual(token, guestCsrf.token, 'Login must rotate the guest CSRF token.');
			identity = { cookie };
			writeHeaders = { ...jsonHeaders, origin, 'x-csrf-token': token };
		} else {
			const payload = await login.json();

			assert.ok(payload && typeof payload === 'object' && 'token' in payload);
			assert.ok(typeof payload.token === 'string');
			issuedToken = payload.token;
			identity = { authorization: `Bearer ${issuedToken}` };
		}
	}

	const grantFile = join(fixture.app, 'qualification-grant.ts');

	if (tokenCrud || (listGrantOnly && auth !== 'cookie')) {
		assert.ok(issuedToken);
		await writeFile(
			grantFile,
			`import assert from "node:assert/strict";
import { bootstrapApp } from "./src/bootstrap/createApp.ts";
import type {Application} from '@getstrata/core/contracts/application';
import { ApiToken } from "./src/models/ApiToken.ts";
import { User } from "./src/models/User.ts";
import { hashApiToken, resolveTokenPepper } from "@getstrata/core/auth/tokenHash";
let owner:Application|undefined;const errors:unknown[]=[];
try {
 const app=await bootstrapApp({migrate:false,mode:'command',onConstructed:application=>{owner=application;return undefined;}});
 const plain=process.env.MODULE_QUALIFICATION_TOKEN;assert.ok(plain);
 assert.equal(process.env.MIGRATION_DATABASE_URL??'','');
 await app.invoke({kind:'command',actor:{kind:'system',policy:'fixture.module-issued-token-grant'}},async({database})=>{
  const tokens=database.model(ApiToken);const hash=hashApiToken(plain, resolveTokenPepper(process.env));
  const token=await tokens.where({token_hash:hash}).first();assert.ok(token,'Grant only the token issued through actual login.');
  assert.equal(token.get('token_hash'),hash);
  if(process.env.MODULE_QUALIFICATION_ROLE==='list-only'){
   assert.deepEqual(JSON.parse(String(token.get('abilities'))), ['targets:list']);
   return;
  }
  const targets=['targets:list','targets:view','targets:create','targets:update','targets:delete'];
  const role=process.env.MODULE_QUALIFICATION_ROLE;
  assert.ok(role==='unscoped' || role==='admin' || role==='member');
  if(role==='unscoped'){
   const granted=JSON.parse(String(token.get('abilities')));
   assert.deepEqual([...granted].sort(), [...targets].sort(), 'Login must issue only the requested role grants.');
  }
  const abilities=role==='unscoped' ? ['targets:list'] : targets;
  token.set('abilities', JSON.stringify(abilities));
  await token.save();
  const stored=await tokens.where({token_hash:hash}).first();assert.ok(stored);
  assert.deepEqual(JSON.parse(String(stored.get('abilities'))), abilities);
  if(role==='unscoped') return;
  const user=await database.model(User).where({id:Number(token.get('user_id'))}).first();assert.ok(user);
  assert.equal(user.get('email'),'demo@example.com');
  const admin=role==='admin';
  user.set('is_admin', admin);
  user.set('mfa_enabled', admin);
  user.set('email_verified_at', new Date().toISOString());
  await user.save();
 });
}catch(error){errors.push(error);}
if(owner)try{const stopped=await owner.stop({reason:'Issued module token grant complete'});if(!stopped.successful)throw new Error('Module token grant owner did not stop cleanly',{cause:stopped});}catch(error){errors.push(error);}
if(errors.length===1)throw errors[0];if(errors.length>1)throw new AggregateError(errors,'Module token grant and cleanup failed.');
`,
		);
		// Verify the issued grants. For the CRUD profile, narrow the
		// token explicitly before testing that the role alone cannot authorize a write.
		await run([grantFile], {
			MODULE_QUALIFICATION_TOKEN: issuedToken,
			MODULE_QUALIFICATION_ROLE: listGrantOnly ? 'list-only' : 'unscoped',
		});
	}

	if (!cookieCrud) {
		await mutate({ ...writeHeaders, ...identity }, 403);
	}

	if (!configured) {
		if (withWeb) {
			const html = await request(`${origin}/targets`, {
				headers: { ...identity, accept: 'text/html' },
				redirect: 'manual',
			});

			assert.equal(html.status, 403, await html.text());
		}

		for (const path of [apiBase, `${apiBase}/1`]) {
			const denied = await request(origin + path, {
				headers: { ...identity, accept: 'application/json' },
			});

			assert.equal(denied.status, 403, await denied.text());
		}
	}

	if (withWeb && configured) {
		const json = await request(origin + apiBase, {
			headers: { ...identity, accept: 'application/json' },
			signal: AbortSignal.timeout(5000),
		});

		assert.equal(json.status, 200, await json.clone().text());
		assert.match(json.headers.get('content-type') ?? '', /application\/json/);
		const collection = await json.json();

		assert.ok(collection && typeof collection === 'object' && 'data' in collection);
		assert.deepEqual(collection.data, [], 'Denied writes must leave the module table empty.');
		const html = await request(`${origin}/targets`, {
			headers: { ...identity, accept: 'text/html' },
			redirect: 'manual',
			signal: AbortSignal.timeout(5000),
		});

		assert.equal(html.status, 200, await html.clone().text());
		assert.match(html.headers.get('content-type') ?? '', /text\/html/);
		const fullPage = await html.text();

		assert.match(fullPage, /<h1>Targets<\/h1>/);
		assert.match(fullPage, /<title>Targets/);
		assert.match(fullPage, /<!doctype html>/i);
		assert.match(fullPage, /<main>/);
		assert.match(fullPage, /<\/html>$/);
		assert.doesNotMatch(html.headers.get('vary') ?? '', /hx-/i);
	}

	if (tokenCrud) {
		assert.ok(issuedToken);
		// Restore the narrowed token's claims for the account's member role.
		await run([grantFile], {
			MODULE_QUALIFICATION_TOKEN: issuedToken,
			MODULE_QUALIFICATION_ROLE: 'member',
		});
	}

	if (crud) {
		const call = (
			path: string,
			method = 'GET',
			body?: object,
			conditional: boolean | string = false,
		) =>
			request(origin + path, {
				method,
				headers: {
					...writeHeaders,
					...identity,
					...(conditional ? { 'if-match': conditional === true ? '*' : conditional } : {}),
				},
				body: body ? JSON.stringify(body) : undefined,
				redirect: 'manual',
				signal: AbortSignal.timeout(5000),
			});

		if (cookieCrud) {
			assert.ok(guestCsrf);
			const stale = await request(origin + apiBase, {
				method: 'POST',
				headers: { ...writeHeaders, ...identity, 'x-csrf-token': guestCsrf.token },
				body: JSON.stringify({ name: 'Rejected with pre-login CSRF token' }),
			});

			assert.equal(stale.status, 403, await stale.clone().text());
			assert.deepEqual(await stale.json(), {
				error: 'Invalid or missing CSRF token.',
				code: 'csrf_token_mismatch',
			});
		}

		const created = await call(apiBase, 'POST', { name: 'Created through scoped API' });

		assert.equal(created.status, 201, await created.clone().text());
		const record = await created.json();

		assert.ok(
			record && typeof record === 'object' && 'id' in record && typeof record.id === 'number',
		);
		const detail = `${apiBase}/${record.id}`;

		const read = await call(detail);

		assert.equal(read.status, 200, await read.clone().text());
		assert.deepEqual(await read.json(), record);
		const originalTag = read.headers.get('etag');

		assert.ok(
			originalTag && /^".+"$/.test(originalTag),
			'A row-only view supplies a strong validator.',
		);
		const unchanged = await request(origin + detail, {
			headers: { ...identity, 'if-none-match': originalTag },
			signal: AbortSignal.timeout(5000),
		});

		assert.equal(unchanged.status, 304, await unchanged.clone().text());
		assert.equal(unchanged.headers.get('etag'), originalTag);
		assert.equal(await unchanged.text(), '');

		if (tokenCrud) {
			assert.ok(issuedToken);
			// The same claims must fail, on an existing record too, while the current account role is
			// one the module policy denies. The module's member grants also reach administrators, so
			// the route abilities admit them and the policy refuses each write.
			await run([grantFile], {
				MODULE_QUALIFICATION_TOKEN: issuedToken,
				MODULE_QUALIFICATION_ROLE: 'admin',
			});
			const me = await call('/api/v1/auth/me');

			assert.equal(me.status, 200, await me.clone().text());
			const account = await me.json();

			assert.ok(account && typeof account === 'object' && 'platformRole' in account);
			assert.equal(account.platformRole, 'admin');
			for (const [method, path] of [
				['POST', apiBase],
				['PATCH', detail],
				['DELETE', detail],
			] as const) {
				const denied = await call(
					path,
					method,
					method === 'DELETE' ? undefined : { name: 'Not admitted' },
					method !== 'POST',
				);

				// Create has no record to conceal. Bound writes must reveal neither existence nor data.
				assert.equal(
					denied.status,
					method === 'POST' ? 403 : 404,
					`${auth} administrator ${method} ${path}: ${await denied.clone().text()}`,
				);

				if (method !== 'POST') {
					assert.deepEqual(await denied.json(), { error: 'Not Found' });
				}
			}

			await run([grantFile], {
				MODULE_QUALIFICATION_TOKEN: issuedToken,
				MODULE_QUALIFICATION_ROLE: 'member',
			});
			assert.deepEqual(await (await call(detail)).json(), record);
		}

		async function visible(name: string | null) {
			let matched = false;

			for (let i = 0; i < 10; i++) {
				const response = await call(apiBase);

				assert.equal(response.status, 200, await response.clone().text());
				const value = await response.json();

				assert.ok(
					value && typeof value === 'object' && 'data' in value && Array.isArray(value.data),
				);
				matched =
					name === null
						? value.data.length === 0
						: value.data.length === 1 && value.data[0]?.name === name;

				if (matched) {
					break;
				}

				await Bun.sleep(1000);
			}

			assert.ok(
				matched,
				'Official sync/Redis worker cache invalidation must expose actual CRUD state.',
			);
		}

		await visible('Created through scoped API');
		const precondition = await call(detail, 'PATCH', { name: 'Rejected without condition' });

		assert.equal(precondition.status, 412, await precondition.clone().text());
		const updated = await call(detail, 'PATCH', { name: 'Updated through ORM' }, originalTag);

		assert.equal(updated.status, 200, await updated.clone().text());
		const updatedRecord = await updated.json();

		assert.ok(updatedRecord && typeof updatedRecord === 'object' && 'name' in updatedRecord);
		assert.equal(updatedRecord.name, 'Updated through ORM');
		const stale = await call(detail, 'PATCH', { name: 'Stale edit' }, originalTag);

		assert.equal(stale.status, 412, await stale.clone().text());
		const latest = await call(detail);

		assert.equal(latest.status, 200);
		assert.notEqual(latest.headers.get('etag'), originalTag);
		assert.deepEqual(await latest.json(), updatedRecord);
		await visible('Updated through ORM');
		const deleted = await call(detail, 'DELETE', undefined, true);

		assert.equal(deleted.status, 204, await deleted.clone().text());
		await visible(null);
		for (const method of ['GET', 'PATCH', 'DELETE']) {
			const absent = await call(
				detail,
				method,
				method === 'PATCH' ? { name: 'Cannot return' } : undefined,
				method !== 'GET',
			);

			assert.equal(absent.status, 404, `${method} missing record: ${await absent.text()}`);
		}
	}

	if (cachedJson) {
		const { assertModuleCachedJson } = await import('../tests/helpers/assertModuleCachedJson');

		await assertModuleCachedJson(origin, apiPrefix, identity);
	}

	supervisor.check();
} catch (error) {
	failures.push(error);

	if (server) {
		console.error(`${server.output}\n${server.error}`);
	}

	if (worker) {
		console.error(`${worker.output}\n${worker.error}`);
	}
} finally {
	// The body has joined every short child; stop each long owner independently.
	await stopChild(server, 'Official HTTP CLI');
	await stopChild(worker, 'Official queue worker');

	if (server) {
		try {
			await assert.rejects(
				() => fetch(`${origin}/health`, { signal: AbortSignal.timeout(2000) }),
				'The owned HTTP listener must stop before its database is removed.',
			);
		} catch (error) {
			failures.push(error);
		}
	}

	if (redis) {
		if (redisPrefixClaimed) {
			try {
				const before = await redisKeys();

				if (before.length) {
					await redis.send('DEL', before);
				}

				const after = await redisKeys();

				assert.deepEqual(after, [], 'Owned Redis prefix must be empty after all producers stop.');
				redisReceipt = {
					prefix: `${ownedRedisPrefix}:`,
					before: redisBefore,
					removed: before,
					after,
				};
			} catch (error) {
				failures.push(error);
			}
		}

		try {
			redis.close();
		} catch (error) {
			failures.push(error);
		}
	}

	try {
		await fixture.close();
	} catch (error) {
		failures.push(error);
	}

	supervisor.release();
}

// This records only confirmed Redis cleanup, even if another owner or the body failed.
if (redisReceipt) {
	console.log(JSON.stringify({ ownedModuleRedisCleanup: redisReceipt }));
}

throwFailures(failures, 'Installed module verification and cleanup failed.');
console.log(
	`PASS installed module ${auth}/${dev ? 'dev' : 'start'}: module-declared model and grants, CLI module discovery, API-only OpenAPI, guest 401, module grants and shutdown`,
);
