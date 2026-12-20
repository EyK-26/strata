/** Packed external application + owned HTTP IdP. No fetch mocks or framework JWT signer. */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { join } from 'node:path';

import { enterpriseIdentityBinding } from '@getstrata/bootstrap/auth/accounts';
import type {
	ExecutionPersistence,
	PersistenceInvocation,
} from '@getstrata/core/contracts/persistence';
import type { Model } from '@getstrata/core/database/model';
import type { TransactionSession } from '@getstrata/core/database/session';

import { availablePort, throwFailures } from '../tests/helpers/childSupervisor.ts';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp.ts';
import { jsonCsrfHeaders, mergeCookies } from '../tests/helpers/jsonCsrf.ts';

const tenancy = process.argv[2];

assert.ok(tenancy === 'rls');
const fixture = await createGeneratedSecurityApp(tenancy, ['--oidc']);

const failures: unknown[] = [];

const cwd = process.cwd();

const previousEnvironment = new Map<string, string | undefined>();

let idp: ReturnType<typeof Bun.serve> | undefined;

let stop: (() => Promise<void>) | undefined;

let invoke: PersistenceInvocation | undefined;

let protocolFailure: unknown;

let protocolFailed = false;

function environment(values: Record<string, string | undefined>): void {
	for (const [name, value] of Object.entries(values)) {
		if (!previousEnvironment.has(name)) {
			previousEnvironment.set(name, process.env[name]);
		}

		if (value === undefined) {
			delete process.env[name];
		} else {
			process.env[name] = value;
		}
	}
}

async function closeApplication(): Promise<void> {
	const close = stop;

	stop = undefined;
	invoke = undefined;

	if (close) {
		await close();
	}
}

try {
	const prefix = `oidc_${crypto.randomUUID().replaceAll('-', '')}`;

	const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

	const wrongKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;

	const codes = new Map<string, URLSearchParams>();

	let mode = 'valid';

	let email = 'DEMO@EXAMPLE.COM';

	let subject = 'owned-provider-user';

	let tokenRequests = 0;

	let expectBasicClient = false;

	let jwksRequests = 0;

	let discoveryRequests = 0;

	let origin = '';

	let issuer = '';

	idp = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			try {
				const url = new URL(request.url);

				if (url.pathname === '/.well-known/openid-configuration') {
					discoveryRequests++;

					return Response.json({
						issuer,
						authorization_endpoint: `${issuer}/authorize`,
						end_session_endpoint: `${issuer}/end-session`,
						token_endpoint: `${issuer}/token`,
						jwks_uri: `${issuer}/jwks`,
					});
				}

				if (url.pathname === '/jwks') {
					jwksRequests++;

					return Response.json({
						keys: [
							{ ...publicKey.export({ format: 'jwk' }), kid: 'q01', alg: 'RS256', use: 'sig' },
						],
					});
				}

				if (url.pathname === '/authorize') {
					const params = url.searchParams;

					assert.equal(params.get('client_id'), 'q01-client');
					assert.equal(params.get('redirect_uri'), `${origin}/auth/oidc/callback`);
					assert.equal(params.get('response_type'), 'code');
					assert.equal(params.get('code_challenge_method'), 'S256');
					for (const name of ['nonce', 'state', 'code_challenge']) {
						assert.ok(params.get(name));
					}

					const code = crypto.randomUUID();

					codes.set(code, new URLSearchParams(params));

					return Response.redirect(
						`${origin}/auth/oidc/callback?${new URLSearchParams({ code, state: params.get('state') ?? '' })}`,
						302,
					);
				}

				if (url.pathname === '/token') {
					tokenRequests++;
					assert.equal(request.method, 'POST');
					assert.ok(
						request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded'),
					);
					const body = new URLSearchParams(await request.text());

					assert.equal(body.get('grant_type'), 'authorization_code');

					if (expectBasicClient) {
						const credentials = Buffer.from('q01-client:q01-fixture-secret').toString('base64');

						assert.equal(request.headers.get('authorization'), `Basic ${credentials}`);
						assert.equal(body.has('client_id'), false);
						assert.equal(body.has('client_secret'), false);
					} else {
						assert.equal(request.headers.has('authorization'), false);
						assert.equal(body.get('client_id'), 'q01-client');
						assert.equal(body.get('client_secret'), 'q01-fixture-secret');
					}

					assert.equal(body.get('redirect_uri'), `${origin}/auth/oidc/callback`);
					const code = body.get('code') ?? '';

					const params = codes.get(code);

					if (!params) {
						return Response.json({ error: 'invalid_grant' }, { status: 400 });
					}

					codes.delete(code);
					assert.equal(
						createHash('sha256')
							.update(body.get('code_verifier') ?? '')
							.digest('base64url'),
						params.get('code_challenge'),
					);

					if (mode === 'outage') {
						return Response.json({ error: 'unavailable' }, { status: 503 });
					}

					const now = Math.floor(Date.now() / 1000);

					const payload: Record<string, unknown> = {
						iss: issuer,
						aud: 'q01-client',
						sub: subject,
						iat: now,
						exp: now + 120,
						nonce: params.get('nonce'),
						email,
						email_verified: true,
						name: 'Q01 Provider User',
						at_hash: createHash('sha256')
							.update('owned-access-token')
							.digest()
							.subarray(0, 16)
							.toString('base64url'),
					};

					if (mode === 'nonce') {
						payload.nonce = 'wrong';
					}

					if (mode === 'issuer') {
						payload.iss = `${issuer}/other`;
					}

					if (mode === 'audience') {
						payload.aud = 'other-client';
					}

					if (mode === 'expired') {
						payload.exp = now - 3600;
					}

					if (mode === 'directory') {
						delete payload.email_verified;
					}

					if (mode === 'unverified') {
						payload.email_verified = false;
					}

					if (mode === 'access-hash') {
						payload.at_hash = 'wrong';
					}

					const encoded = [{ alg: 'RS256', typ: 'JWT', kid: 'q01' }, payload]
						.map((value) => Buffer.from(JSON.stringify(value)).toString('base64url'))
						.join('.');

					const signature = sign(
						'RSA-SHA256',
						Buffer.from(encoded),
						mode === 'signature' ? wrongKey : privateKey,
					).toString('base64url');

					return Response.json({
						access_token: 'owned-access-token',
						token_type: 'Bearer',
						id_token: `${encoded}.${signature}`,
					});
				}

				return new Response('Not found', { status: 404 });
			} catch (error) {
				if (!protocolFailed) {
					protocolFailure = error;
					protocolFailed = true;
				}

				return new Response('Fixture protocol assertion failed', { status: 500 });
			}
		},
	});
	issuer = `http://127.0.0.1:${idp.port}`;
	const port = await availablePort('OIDC port probe and cleanup failed.');

	origin = `http://127.0.0.1:${port}`;
	environment({
		DATABASE_URL: fixture.runtimeUrl,
		APP_DATABASE_URL: fixture.runtimeUrl,
		OPERATIONS_DATABASE_URL: fixture.operationsUrl ?? '',
		MIGRATION_DATABASE_URL: fixture.migrationUrl,
		APP_ENV: 'local',
		APP_DEBUG: 'false',
		APP_NAME: 'Q01 OIDC',
		APP_KEY_PREFIX: prefix,
		APP_URL: origin,
		OIDC_REDIRECT_URI: `${origin}/auth/oidc/callback`,
		FRONTEND_MODE: 'react',
		TENANCY_DRIVER: tenancy,
		AUTH_DEV_HEADERS: 'false',
		SESSION_SECRET: 'q01-oidc-fixture-session-secret-at-least-32',
		TOKEN_HASH_PEPPER: 'q01-oidc-pepper',
		FEATURE_FIELD_ENCRYPTION: 'true',
		KMS_ENCRYPTION_KEYRING: JSON.stringify({
			version: 2,
			activeKeyId: 'fixture',
			encryptionKeys: { fixture: Buffer.alloc(32, 17).toString('base64') },
			lookupKey: Buffer.alloc(32, 241).toString('hex'),
		}),
		FEATURE_OAUTH: 'true',
		FEATURE_SAML: 'false',
		FEATURE_SCIM: 'false',
		FEATURE_MFA: 'true',
		FEATURE_REGISTRATION: 'true',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		MAIL_DRIVER: 'log',
		OAUTH_STATE_SECRET: 'q01-oidc-fixture-state-secret-at-least-32',
		OIDC_ISSUER: issuer,
		OIDC_CLIENT_ID: 'q01-client',
		OIDC_CLIENT_SECRET: 'q01-fixture-secret',
	});
	environment({ OIDC_ALLOW_PRIVATE: undefined, STRATA_SCHEMA: undefined });
	process.chdir(fixture.app);
	const migration = Bun.spawn(
		[
			process.execPath,
			join(fixture.app, 'node_modules/@getstrata/cli/cli.ts'),
			'migrate',
			'--seed',
		],
		{
			cwd: fixture.app,
			env: {
				...process.env,
			},
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 60000,
			killSignal: 'SIGKILL',
		},
	);

	const migrationResults = await Promise.allSettled([
		migration.exited,
		new Response(migration.stdout).text(),
		new Response(migration.stderr).text(),
	] as const);

	const migrationFailures = migrationResults.flatMap((result) =>
		result.status === 'rejected' ? [result.reason] : [],
	);

	const [migrationCode, migrationOut, migrationErr] = migrationResults;

	if (migrationCode.status === 'fulfilled') {
		try {
			assert.equal(
				migrationCode.value,
				0,
				`${migrationOut.status === 'fulfilled' ? migrationOut.value : ''}${migrationErr.status === 'fulfilled' ? migrationErr.value : ''}`,
			);
		} catch (error) {
			migrationFailures.push(error);
		}
	}

	throwFailures(migrationFailures, 'OIDC migration exit/output collection failed.');
	// Administrative credentials belong to the isolated migration command only.
	for (const name of [
		'MIGRATION_DATABASE_URL',
		'RLS_TEST_DATABASE_URL',
		'POSTGRES_PASSWORD',
		'STRATA_APP_PASSWORD',
	]) {
		environment({ [name]: undefined });
	}

	const { bootstrapApp } = await import(join(fixture.app, 'src/bootstrap/createApp.ts'));

	async function bootApplication() {
		const boot = await bootstrapApp({
			migrate: false,
			mode: 'http',
			server: { port, native: { hostname: '127.0.0.1' } },
		});

		const owner = boot.application;

		stop = async () => {
			const result = await owner.stop({ reason: 'OIDC acceptance owner complete' });

			if (!result.successful) {
				throw new Error('OIDC application cleanup was not confirmed', { cause: result });
			}
		};
		assert.equal('operations' in boot, false, 'HTTP boot must not expose command operations');
		invoke = boot.invoke;
		assert.ok(boot.server);
		assert.equal(boot.server.url.origin, origin);
	}

	async function reboot(values: Record<string, string | undefined>) {
		await closeApplication();
		environment(values);
		await bootApplication();
	}

	await bootApplication();
	const tenant = { id: 1, slug: 'default' };

	const run = <T>(work: (ports: ExecutionPersistence) => Promise<T>) => {
		assert.ok(invoke);

		return invoke(
			{
				kind: 'command',
				tenant: { id: tenant.id },
				actor: { kind: 'system', policy: 'fixture.oidc-user' },
			},
			work,
		);
	};

	const withTenant = <T>(work: (selected: TransactionSession) => Promise<T>) =>
		run(({ database, policy }) =>
			tenancy === 'rls'
				? policy.run(database, { kind: 'tenant', tenantId: tenant.id }, work)
				: database.transaction(work),
		);

	const request = (url: string, cookie = '') =>
		fetch(url, {
			redirect: 'manual',
			headers: { cookie, accept: 'application/json' },
			signal: AbortSignal.timeout(10000),
		});

	async function handshake() {
		const start = await request(`${origin}/auth/oidc`);

		assert.equal(start.status, 302);
		const cookie = mergeCookies(start);

		const sealed = start.headers.getSetCookie().find((value) => value.startsWith('oidc_pkce='));

		assert.ok(sealed?.includes('HttpOnly'));
		assert.match(sealed ?? '', /^oidc_pkce=v1\.[A-Za-z0-9_-]+;/);
		const authorization = new URL(start.headers.get('location') ?? '');

		const encrypted = Buffer.from(
			(sealed?.split(';')[0] ?? '').slice('oidc_pkce=v1.'.length),
			'base64url',
		).toString('utf8');

		for (const name of ['state', 'nonce']) {
			const value = authorization.searchParams.get(name);

			assert.ok(value);
			assert.ok(!encrypted.includes(value), `PKCE cookie disclosed ${name}`);
		}

		const authorize = await request(start.headers.get('location') ?? '');

		assert.equal(authorize.status, 302);

		return { cookie, callback: authorize.headers.get('location') ?? '' };
	}

	async function denied(response: Response, status: number, message: string) {
		assert.equal(response.status, status);
		assert.ok(response.headers.get('content-type')?.includes('application/json'));
		assert.deepEqual(await response.json(), { error: message });
		assert.ok(
			response.headers
				.getSetCookie()
				.some((value) => value.startsWith('oidc_pkce=') && value.includes('Max-Age=0')),
		);
		assert.ok(
			!response.headers.getSetCookie().some((value) => value.startsWith(`${prefix}_session=`)),
		);
	}

	async function login(expectedEmail: string) {
		const issued = await handshake();

		const result = await request(issued.callback, issued.cookie);

		assert.equal(result.status, 302, await result.text());
		assert.equal(result.headers.get('location'), '/');
		const cookie = mergeCookies(result, issued.cookie);

		assert.ok(
			result.headers
				.getSetCookie()
				.some((value) => value.startsWith('oidc_pkce=') && value.includes('Max-Age=0')),
		);
		const me = await request(`${origin}/api/v1/auth/me`, cookie);

		assert.equal(me.status, 200);
		const user = await me.json();

		assert.ok(user !== null && typeof user === 'object' && !Array.isArray(user));
		assert.ok('email' in user && 'platformRole' in user && 'id' in user && 'workspace' in user);
		assert.ok(typeof user.id === 'number');
		assert.equal(user.email, expectedEmail);
		assert.equal(user.platformRole, 'member');
		assert.ok(user.workspace !== null && typeof user.workspace === 'object');
		assert.ok('id' in user.workspace && 'slug' in user.workspace);
		assert.equal(user.workspace.id, tenant.id);
		assert.equal(user.workspace.slug, tenant.slug);
		const replay = await request(issued.callback, issued.cookie);

		await denied(replay, 400, 'Invalid OIDC response.');

		return user.id;
	}

	const { User } = await import(join(fixture.app, 'src/models/User.ts'));

	const { createFieldEncryptionCodec } = (await import(
		fixture.resolve('@getstrata/core/crypto/fieldEncryption')
	)) as typeof import('@getstrata/core/crypto/fieldEncryption');

	const { accounts } = await import(join(fixture.app, 'src/bootstrap/authDirectory.ts'));

	// The configured keyring encrypts account emails, so users are found by their email lookup.
	const accountEmails = accounts.bindEmails(createFieldEncryptionCodec(process.env));

	const binding = enterpriseIdentityBinding(
		tenant.id,
		'oidc',
		JSON.stringify([issuer, 'q01-client', '']),
		subject,
	);

	const [demo] = await withTenant((database) =>
		database.execute<{ id: number }>({
			text: 'SELECT id FROM users WHERE email_lookup = $1 AND tenant_id = $2',
			params: [accountEmails.emailIdentifier('demo@example.com'), tenant.id],
		}),
	);

	assert.ok(demo);
	await run(({ database, policy }) =>
		policy.run(
			database,
			{ kind: 'identifier', identifier: binding.bindingKey },
			async (selected) => {
				await selected.execute({
					text: 'INSERT INTO auth_external_identities (binding_key, provider_key, workspace_id, user_id) VALUES ($1, $2, $3, $4)',
					params: [binding.bindingKey, binding.providerKey, tenant.id, demo.id],
				});
			},
		),
	);
	const demoId = await login('demo@example.com');

	assert.equal(demoId, demo.id);
	email = 'renamed@example.test';
	assert.equal(
		await login('demo@example.com'),
		demoId,
		'The same subject keeps its account when the profile address changes.',
	);
	email = 'New.Q01@Example.Test';
	subject = 'owned-provider-new-user';
	const newId = await login('new.q01@example.test');

	assert.notEqual(newId, demoId);
	assert.equal(await login('new.q01@example.test'), newId);

	type UserFields = {
		id: number;
		email: string;
		tenant_id: number;
		mfa_enabled: boolean | number;
		is_active: boolean | number;
	};

	await withTenant(async (selected) => {
		const users = selected.model<UserFields, 'id', Model<UserFields, 'id'>>(User);

		assert.equal(
			await users
				.where({ ...accountEmails.emailWhere('new.q01@example.test'), tenant_id: tenant.id })
				.count(),
			1,
		);
		const jit = await users
			.where({ ...accountEmails.emailWhere('new.q01@example.test'), tenant_id: tenant.id })
			.first();

		assert.ok(jit);
		assert.match(String(jit.get('email')), /^enc:v2:/, 'JIT provisioning encrypts the email.');
		assert.equal(jit.get('id'), newId);
		assert.equal(jit.get('tenant_id'), tenant.id);
		const user = await users.where({ id: demoId, tenant_id: tenant.id }).first();

		assert.ok(user);
		assert.equal(user.get('tenant_id'), tenant.id);
		user.set('mfa_enabled', true);
		await user.save();
		const saved = await users.where({ id: demoId, tenant_id: tenant.id }).first();

		assert.ok(saved);
		assert.equal(saved.get('tenant_id'), tenant.id);
		const enabled = saved.get('mfa_enabled');

		assert.ok(enabled === true || enabled === 1);
	});
	email = 'DEMO@EXAMPLE.COM';
	subject = 'owned-provider-user';
	const mfaIssued = await handshake();

	const mfa = await request(mfaIssued.callback, mfaIssued.cookie);

	assert.equal(mfa.status, 302);
	assert.equal(mfa.headers.get('location'), '/login/mfa');
	assert.ok(mfa.headers.getSetCookie().some((value) => value.startsWith(`${prefix}_mfa_pending=`)));
	const pending = await request(`${origin}/api/v1/auth/me`, mergeCookies(mfa, mfaIssued.cookie));

	assert.equal(pending.status, 401, 'Pending MFA must not grant a session.');
	await pending.text();
	await withTenant(async (selected) => {
		const users = selected.model<UserFields, 'id', Model<UserFields, 'id'>>(User);

		const user = await users.where({ id: demoId, tenant_id: tenant.id }).first();

		assert.ok(user);
		assert.equal(user.get('tenant_id'), tenant.id);
		user.set('mfa_enabled', false);
		user.set('is_active', false);
		await user.save();
		const saved = await users.where({ id: demoId, tenant_id: tenant.id }).first();

		assert.ok(saved);
		assert.equal(saved.get('tenant_id'), tenant.id);
		const mfa = saved.get('mfa_enabled'),
			active = saved.get('is_active');

		assert.ok(mfa === false || mfa === 0);
		assert.ok(active === false || active === 0);
	});
	const inactiveIssued = await handshake();

	const inactive = await request(inactiveIssued.callback, inactiveIssued.cookie);

	assert.equal(inactive.status, 403);
	assert.deepEqual(await inactive.json(), { error: 'Account unavailable.' });
	for (const failure of [
		'nonce',
		'issuer',
		'audience',
		'expired',
		'unverified',
		'access-hash',
		'signature',
		'outage',
	]) {
		mode = failure;
		const issued = await handshake();

		await denied(await request(issued.callback, issued.cookie), 400, 'Invalid OIDC response.');
	}

	mode = 'valid';
	const issued = await handshake();

	const before = tokenRequests;

	await denied(await request(issued.callback), 403, 'Invalid OIDC state.');
	const changed = new URL(issued.callback);

	changed.searchParams.set('state', 'not-the-issued-state');
	await denied(await request(changed.href, issued.cookie), 403, 'Invalid OIDC state.');
	assert.equal(tokenRequests, before, 'Rejected handshake must not reach the token endpoint.');
	environment({ FEATURE_OAUTH: 'false' });
	const capturedFlag = await request(`${origin}/auth/oidc`);

	assert.equal(
		capturedFlag.status,
		302,
		'The existing owner keeps its captured true OAuth flag until reboot.',
	);
	assert.equal(new URL(capturedFlag.headers.get('location') ?? '').pathname, '/authorize');
	await capturedFlag.text();
	assert.equal(tokenRequests, before, 'Captured-flag observation must not exchange a token.');
	assert.equal(
		discoveryRequests,
		1,
		'One application owns one OIDC provider, so every flow reuses its cached discovery.',
	);
	await reboot({ FEATURE_REGISTRATION: 'false', FEATURE_OAUTH: 'true' });
	email = 'not-provisioned@example.test';
	subject = 'unprovisioned-provider-user';
	const unprovisioned = await handshake();

	const refused = await request(unprovisioned.callback, unprovisioned.cookie);

	assert.equal(refused.status, 403);
	assert.deepEqual(await refused.json(), { error: 'OIDC user is not provisioned.' });
	await withTenant(async (selected) => {
		const users = selected.model<UserFields, 'id', Model<UserFields, 'id'>>(User);

		assert.equal(
			await users
				.where({
					...accountEmails.emailWhere('not-provisioned@example.test'),
					tenant_id: tenant.id,
				})
				.count(),
			0,
		);
	});
	// A flag is exactly true or false: any other spelling stops boot instead of reading as off.
	for (const flag of ['1', 'TRUE']) {
		await closeApplication();
		environment({ FEATURE_OAUTH: flag });
		await assert.rejects(bootApplication(), {
			message: `Invalid environment:\n  FEATURE_OAUTH="${flag}": expected true or false`,
		});
	}

	{
		await reboot({ FEATURE_OAUTH: 'false' });
		const start = await request(`${origin}/auth/oidc`);

		assert.equal(start.status, 404);
		await start.text();
		const callback = await request(issued.callback, issued.cookie);

		assert.equal(callback.status, 404);
		await callback.text();
	}

	assert.equal(tokenRequests, 19);
	// Exercise an Okta-style confidential client through the generated workspace configuration.
	expectBasicClient = true;
	// Select the provider entirely from the workspace map. Keep a second connection
	// present so the fixture would detect accidental use of the last registration.
	const workspaceProvider = {
		OIDC_ISSUER: issuer,
		OIDC_CLIENT_ID: 'q01-client',
		OIDC_RP_INITIATED_LOGOUT: 'true',
		OIDC_TOKEN_AUTH_METHOD: 'client_secret_basic',
		OIDC_CLIENT_SECRET: 'q01-fixture-secret',
		OIDC_REDIRECT_URI: `${origin}/auth/oidc/callback`,
	};

	const enterpriseSettings = (namespace: string, sessionRevision?: number) =>
		JSON.stringify({
			1: {
				required: true,
				sessionMaxAgeSeconds: 600,
				sessionRevision,
				oidc: {
					...workspaceProvider,
					OIDC_IDENTITY_NAMESPACE: namespace,
					OIDC_TRUST_PROVIDER_EMAIL: sessionRevision ? 'true' : 'false',
				},
			},
			2: {
				required: true,
				oidc: {
					...workspaceProvider,
					OIDC_CLIENT_ID: 'other',
					OIDC_TOKEN_AUTH_METHOD: 'client_secret_post',
					OIDC_REDIRECT_URI: 'https://other.example.test/auth/oidc/callback',
				},
			},
		});

	await reboot({
		FEATURE_OAUTH: 'true',
		OIDC_ISSUER: undefined,
		OIDC_CLIENT_ID: undefined,
		OIDC_CLIENT_SECRET: undefined,
		OIDC_REDIRECT_URI: undefined,
		ENTERPRISE_SSO_WORKSPACES: enterpriseSettings(''),
	});
	const workspacePage = await fetch(`${origin}/login`, { headers: { accept: 'text/html' } });

	assert.equal(workspacePage.status, 200);
	const html = await workspacePage.text();

	assert.match(html, /href="\/auth\/oidc"/);
	assert.doesNotMatch(html, /name="password"|href="\/auth\/saml"/);
	const csrf = await jsonCsrfHeaders(origin);

	const passwordAttempt = await fetch(`${origin}/api/v1/auth/login`, {
		method: 'POST',
		redirect: 'manual',
		headers: csrf.headers,
		body: JSON.stringify({ email: 'new.q01@example.test', password: 'unexpected-password' }),
	});

	assert.equal(passwordAttempt.status, 403);
	assert.deepEqual(await passwordAttempt.json(), { error: 'Enterprise sign-in is required.' });
	email = 'new.q01@example.test';
	subject = 'owned-provider-new-user';
	const mapped = await handshake();

	const completion = await request(mapped.callback, mapped.cookie);

	assert.equal(completion.status, 302, await completion.text());
	assert.ok(
		completion.headers
			.getSetCookie()
			.some(
				(cookie) => cookie.startsWith(`${prefix}_session=`) && /; Max-Age=600(?:;|$)/i.test(cookie),
			),
	);
	const mappedCookie = mergeCookies(completion, mapped.cookie);

	const mappedProfile = await request(`${origin}/api/v1/auth/me`, mappedCookie);

	assert.equal(mappedProfile.status, 200);
	const profile: unknown = await mappedProfile.json();

	assert.ok(profile && typeof profile === 'object' && 'id' in profile && profile.id === newId);
	assert.equal(tokenRequests, 20);
	const logoutProof = await jsonCsrfHeaders(origin, mappedCookie);

	const logout = await fetch(`${origin}/logout`, {
		method: 'POST',
		redirect: 'manual',
		headers: logoutProof.headers,
		body: '{}',
	});

	assert.equal(logout.status, 303, await logout.text());
	const endSession = new URL(logout.headers.get('location') ?? '');

	assert.equal(endSession.origin, issuer);
	assert.equal(endSession.pathname, '/end-session');
	assert.equal(endSession.searchParams.get('client_id'), 'q01-client');
	assert.equal(endSession.searchParams.get('post_logout_redirect_uri'), `${origin}/login`);
	const signedOut = await request(`${origin}/api/v1/auth/me`, mappedCookie);

	assert.equal(
		signedOut.status,
		401,
		'Revoke the local session before redirecting to the provider.',
	);
	await signedOut.text();
	const again = await handshake();

	const fresh = await request(again.callback, again.cookie);

	assert.equal(fresh.status, 302, await fresh.text());
	const freshCookie = mergeCookies(fresh, again.cookie);

	const admitted = await request(`${origin}/api/v1/auth/me`, freshCookie);

	assert.equal(admitted.status, 200);
	await admitted.text();
	assert.equal(tokenRequests, 21);
	// The default still refuses an absent verification claim.
	mode = 'directory';
	const absent = await handshake();

	await denied(await request(absent.callback, absent.cookie), 400, 'Invalid OIDC response.');
	await reboot({ ENTERPRISE_SSO_WORKSPACES: enterpriseSettings('', 2) });
	const previousSession = await request(`${origin}/api/v1/auth/me`, freshCookie);

	assert.equal(previousSession.status, 401);
	await previousSession.text();
	mode = 'unverified';
	const rejected = await handshake();

	await denied(await request(rejected.callback, rejected.cookie), 400, 'Invalid OIDC response.');
	mode = 'directory';
	const reissued = await handshake();

	const current = await request(reissued.callback, reissued.cookie);

	assert.equal(current.status, 302, await current.text());
	const currentCookie = mergeCookies(current, reissued.cookie);

	const renewedProfile = await request(`${origin}/api/v1/auth/me`, currentCookie);

	assert.equal(renewedProfile.status, 200);
	const renewed: unknown = await renewedProfile.json();

	assert.ok(renewed && typeof renewed === 'object' && 'id' in renewed && renewed.id === newId);
	assert.equal(tokenRequests, 24);
	await reboot({ ENTERPRISE_SSO_WORKSPACES: enterpriseSettings('replacement', 2) });
	const retired = await request(`${origin}/api/v1/auth/me`, currentCookie);

	assert.equal(retired.status, 401, 'A session cannot transfer to a replacement provider.');
	await retired.text();

	assert.ok(jwksRequests > 0);
} catch (error) {
	failures.push(error);
} finally {
	const transportCleanup: unknown[] = [];

	try {
		await closeApplication();
	} catch (error) {
		transportCleanup.push(error);
	}
	try {
		await idp?.stop(true);
	} catch (error) {
		transportCleanup.push(error);
	}

	// Observe protocol failure after both transports stop, including falsy late failures.
	if (protocolFailed) {
		failures.push(protocolFailure);
	}

	failures.push(...transportCleanup);
	try {
		process.chdir(cwd);
	} catch (error) {
		failures.push(error);
	}
	for (const [name, value] of previousEnvironment) {
		try {
			if (value === undefined) {
				delete process.env[name];
			} else {
				process.env[name] = value;
			}
		} catch (error) {
			failures.push(error);
		}
	}

	try {
		await fixture.close();
	} catch (error) {
		failures.push(error);
	}
}
throwFailures(failures, 'OIDC acceptance and cleanup failed.');
console.log(
	`Packed ${tenancy} OIDC passed: real discovery/authorize/token/JWKS, PKCE, persisted cookie login, subject binding/JIT, invalid claims, replay, state and feature gates.`,
);
