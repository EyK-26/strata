import { afterEach, expect, spyOn, test } from 'bun:test';
import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BootstrappedApp } from '@getstrata/bootstrap/application';
import { enterpriseIdentityBinding } from '@getstrata/bootstrap/auth/accounts';
import { oidcAccessTokenHash } from '@getstrata/core/auth/oauth/oidcIdToken';
import { hashPassword } from '@getstrata/core/auth/password';
import { resolveTokenPepper } from '@getstrata/core/auth/tokenHash';
import type {
	ExecutionPersistence,
	ScopedPolicy,
	SelectedSession,
} from '@getstrata/core/contracts/persistence';
import { createFieldEncryptionCodec } from '@getstrata/core/crypto/fieldEncryption';
import { createMfaSecretCodec, protectMfaSecret } from '@getstrata/core/crypto/mfaSecret';
import type { Model } from '@getstrata/core/database/model';
import { generateRecoveryCodes, hashRecoveryCode } from '@getstrata/core/security/recoveryCodes';
import { AuthEvents } from '@getstrata/core/security/securityEvents';
import { generateTotp } from '@getstrata/core/security/totp';
import { SQL } from 'bun';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../packages/strata-starter/src/generate.ts';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { bootOnFreePort } from '../helpers/freePort.ts';
import { csrfCookieValue, jsonCsrfHeaders, mergeCookies } from '../helpers/jsonCsrf';
import { createOperationsRole } from '../helpers/operationsRole';
import { fixtureLayers, parseFixtureArgs } from '../helpers/starterFixture.ts';
import { installGeneratedAppDependencies, repoRoot } from '../unit/cli/helpers';

type FixtureUserRow = Record<string, unknown> & {
	id: number;
	name: string;
	email: string;
	password: string;
	auth_version: number;
	is_active: boolean;
	tenant_id: number;
	mfa_secret: string | null;
	mfa_recovery_codes: string;
};

async function installObserverFixture(app: string): Promise<void> {
	const path = join(app, 'src/models/User.ts');

	let source = await readFile(path, 'utf8');

	source =
		'import {createServiceToken} from "@getstrata/core/contracts/token";\nimport {valueService} from "@getstrata/core/contracts/services";\nimport type {ModelObserver} from "@getstrata/core/database/definitions";\n' +
		source;
	source = source
		.replace(
			'class User extends defineModel({',
			'const FixtureObserver=createServiceToken<ModelObserver<User>>("fixture.user.observer");\nexport function fixtureObserverService(observer:ModelObserver<User>){return valueService(FixtureObserver,observer); }\nclass User extends defineModel({',
		)
		.replace(
			'  static $fillable =',
			'  static $observers = [FixtureObserver];\n  static $fillable =',
		);

	if (
		!source.includes('const FixtureObserver=') ||
		!source.includes('static $observers = [FixtureObserver]')
	) {
		throw new Error('Generated observer fixture did not match the User model class.');
	}

	await writeFile(path, source);
}

const original = { ...process.env };

const adminSource = process.env.MIGRATION_DATABASE_URL;

const runtimeSource = process.env.RLS_TEST_DATABASE_URL ?? process.env.APP_DATABASE_URL;

afterEach(() => {
	process.chdir(repoRoot);
	for (const key of Object.keys(process.env)) {
		if (!(key in original)) {
			delete process.env[key];
		}
	}

	Object.assign(process.env, original);
});

async function withApp(tenancy: 'rls', verify: (app: string, admin: SQL) => Promise<void>) {
	const root = await mkdtemp(join(tmpdir(), 'strata-account-state-'));

	const name = `account_state_${crypto.randomUUID().replaceAll('-', '')}`;

	let control: SQL | undefined, admin: SQL | undefined;

	let created = false;

	let operations: Awaited<ReturnType<typeof createOperationsRole>> | undefined;

	try {
		const flags = parseFixtureArgs([
			'app',
			'--frontend=react',
			`--tenancy=${tenancy}`,
			'--scim',
			'--oidc',
			'--api-tokens',
			'--mfa',
			'--email-verification',
			'--yes',
		]);

		const app = join(root, 'app');

		generateProject({
			projectName: 'app',
			targetDir: app,
			layers: fixtureLayers(flags),
			templateRoot: resolveTemplateRoot(),
		});
		await installObserverFixture(app);
		const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));

		for (const part of ['core', 'bootstrap', 'cli']) {
			pkg.dependencies[`@getstrata/${part}`] = `file:${join(repoRoot, `packages/strata-${part}`)}`;
		}

		await writeFile(join(app, 'package.json'), JSON.stringify(pkg));
		installGeneratedAppDependencies(app);
		process.chdir(app);
		Object.assign(process.env, {
			APP_ENV: 'local',
			FRONTEND_MODE: 'react',
			AUTH_DEV_HEADERS: 'false',
			AUTH_BASIC_ENABLED: 'true',
			TENANCY_DRIVER: tenancy,
			SCIM_TENANT_TOKENS: '1:fixture-one,2:fixture-two',
			SCIM_BEARER_TOKEN: '',
			REDIS_URL: '',
			SESSION_SECRET: 'dev-mfa-enrollment-secret-at-least-32-characters',
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			MAIL_DRIVER: 'log',
			KMS_ENCRYPTION_KEYRING: encryptionKeyring('a'.repeat(64)),
			// OIDC is selected, so every boot needs settings; the sign-in case supplies an IdP.
			OIDC_ISSUER: 'http://127.0.0.1:8080',
			OIDC_CLIENT_ID: 'fixture',
			OIDC_CLIENT_SECRET: 'fixture-secret',
			OIDC_REDIRECT_URI: 'http://127.0.0.1:3000/auth/oidc/callback',
		});
		delete process.env.KMS_ENCRYPTION_ACTIVE_KEY;

		if (!adminSource || !runtimeSource) {
			throw new Error('Dedicated Postgres roles required');
		}

		control = new SQL(postgresUrlOptions(adminSource));
		await control.unsafe(`CREATE DATABASE ${name}`);
		created = true;
		const a = new URL(adminSource),
			r = new URL(runtimeSource);

		a.pathname = r.pathname = `/${name}`;
		process.env.DATABASE_URL = r.href;
		process.env.APP_DATABASE_URL = r.href;
		process.env.MIGRATION_DATABASE_URL = a.href;

		if (tenancy === 'rls') {
			operations = await createOperationsRole(a.href);
			process.env.OPERATIONS_DATABASE_URL = operations.url;
		}

		admin = new SQL(postgresUrlOptions(a.href));
		const { migrations } = await import(join(app, 'src/bootstrap/createApp.ts'));

		await migrations.migrate({ ...process.env });
		await verify(app, admin);
	} finally {
		process.chdir(repoRoot);
		await admin?.close();

		if (created) {
			await control?.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
		}

		await operations?.drop();
		await control?.close();
		await rm(root, { recursive: true, force: true });
	}
}

/** The generated app's account email storage under this process's keyring (encryption is on). */
async function accountEmails(app: string) {
	const { accounts } = await import(join(app, 'src/bootstrap/createApp.ts'));

	return accounts.bindAccounts(
		createFieldEncryptionCodec(process.env),
		resolveTokenPepper(process.env),
	) as {
		emailColumns(email: string): { email: string; email_lookup?: string };
		emailWhere(email: string): Record<string, string>;
		revealEmail(stored: string): string;
		runWithLockedAuthUser(
			ports: { database: SelectedSession; policy: ScopedPolicy },
			id: number,
			work: () => Promise<void>,
		): Promise<void>;
	};
}

async function responseObject(response: Response): Promise<Record<string, unknown>> {
	const body: unknown = await response.json();

	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		throw new Error('Expected response object');
	}

	return body as Record<string, unknown>;
}

async function responseToken(response: Response): Promise<string> {
	const token = (await responseObject(response)).token;

	if (typeof token !== 'string' || !token) {
		throw new Error('Expected credential');
	}

	return token;
}

for (const tenancy of ['rls'] as const) {
	test(
		`generated postgres ${tenancy} suspension fences every credential, replay and concurrent issuance without losing tenant isolation`,
		async () =>
			withApp(tenancy, async (app, admin) => {
				// Exercise the real local tenant selector for the account in workspace two.
				process.env.TENANT_DEV_HEADERS = 'true';
				const workspace = { 'x-tenant-id': '2' };

				const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

				const { User, fixtureObserverService } = await import(join(app, 'src/models/User.ts'));

				const emails = await accountEmails(app);

				let reject = false;

				let observedUserId: number | undefined;

				process.env.API_TOKEN_DEFAULT_EXPIRY_DAYS = '1';
				let idp: ReturnType<typeof Bun.serve> | undefined;

				const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

				const challenges = new Map<string, string>();

				idp = Bun.serve({
					port: 0,
					async fetch(request) {
						const url = new URL(request.url),
							issuer = idp?.url.origin;

						if (url.pathname === '/.well-known/openid-configuration') {
							return Response.json({
								issuer,
								authorization_endpoint: `${issuer}/authorize`,
								token_endpoint: `${issuer}/token`,
								jwks_uri: `${issuer}/jwks`,
							});
						}

						if (url.pathname === '/jwks') {
							return Response.json({
								keys: [
									{
										...publicKey.export({ format: 'jwk' }),
										kid: 'fixture',
										alg: 'RS256',
										use: 'sig',
									},
								],
							});
						}

						if (url.pathname !== '/token') {
							return new Response('missing', { status: 404 });
						}

						const form = await request.formData(),
							code = String(form.get('code'));

						const verifier = createHash('sha256')
							.update(String(form.get('code_verifier')))
							.digest('base64url');

						if (challenges.get(code) !== verifier) {
							return new Response('PKCE failed', { status: 400 });
						}

						challenges.delete(code);
						const now = Math.floor(Date.now() / 1000);

						const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'fixture' })).toString(
							'base64url',
						);

						const payload = Buffer.from(
							JSON.stringify({
								iss: issuer,
								aud: 'fixture',
								sub: 'fixture-target',
								email: 'TARGET@EXAMPLE.TEST',
								email_verified: true,
								name: 'Target',
								nonce: code,
								at_hash: oidcAccessTokenHash('fixture-access'),
								iat: now,
								exp: now + 300,
							}),
						).toString('base64url');

						const input = `${header}.${payload}`;

						const signature = createSign('RSA-SHA256').update(input).sign(privateKey, 'base64url');

						return Response.json({
							access_token: 'fixture-access',
							id_token: `${input}.${signature}`,
						});
					},
				});
				const issuer = idp.url.origin;

				// The flat settings are workspace 1; this connection is workspace 2's.
				process.env.OIDC_ISSUER = '';
				process.env.OIDC_CLIENT_ID = '';
				process.env.OIDC_CLIENT_SECRET = '';
				const observer = fixtureObserverService({
					updated(model: { get(key: string): unknown }) {
						if (reject && model.get('id') === observedUserId) {
							throw new Error('injected account-state observer failure');
						}
					},
				});

				const { value: boot, origin } = await bootOnFreePort(async (port, origin) => {
					process.env.ENTERPRISE_SSO_WORKSPACES = JSON.stringify({
						2: {
							oidc: {
								OIDC_ISSUER: issuer,
								OIDC_CLIENT_ID: 'fixture',
								OIDC_CLIENT_SECRET: 'fixture-secret',
								OIDC_IDENTITY_NAMESPACE: 'fixture',
								OIDC_REDIRECT_URI: `${origin}/auth/oidc/callback`,
							},
						},
					});

					return bootstrapApp({
						migrate: false,
						mode: 'http',
						server: { port, native: { hostname: '127.0.0.1' } },
						services: [observer],
					});
				});

				const server = boot.server;

				if (!server) {
					throw new Error('Expected owned HTTP server');
				}

				expect(`http://127.0.0.1:${server.port}`).toBe(origin);
				let command: BootstrappedApp | undefined;

				let invokeFixture = boot.invoke;

				const selectedUsers = (database: SelectedSession) =>
					database.model<FixtureUserRow, 'id', Model<FixtureUserRow, 'id'>>(User);

				const run = <T>(
					work: (database: SelectedSession, policy: ScopedPolicy) => T | Promise<T>,
				): Promise<T> =>
					invokeFixture(
						{ kind: 'command', actor: { kind: 'system', policy: 'fixture.account-state' } },
						({ database, policy }: ExecutionPersistence) => work(database, policy),
					);

				const password = 'Initial!Password123',
					secret = 'JBSWY3DPEHPK3PXP';

				const recoveryCodes = generateRecoveryCodes(32);

				let recoveryIndex = 0;

				const nextProof = () => {
					const proof = recoveryCodes[recoveryIndex++];

					if (!proof) {
						throw new Error('Recovery code fixture exhausted.');
					}

					return proof;
				};

				let release = () => {};

				let blocked: Promise<unknown> | undefined;

				const concurrent: Promise<unknown>[] = [];

				try {
					expect(boot.operations).toBeUndefined();

					if (tenancy === 'rls') {
						command = await bootstrapApp({ migrate: false, mode: 'command', services: [observer] });

						if (!command?.operations) {
							throw new Error('Missing fixture operations invocation.');
						}

						invokeFixture = command.operations;
					}

					const [role] = await boot.invoke(
						{
							kind: 'command',
							actor: { kind: 'system', policy: 'fixture.account-state-main-role' },
						},
						({ database }: ExecutionPersistence) =>
							database.execute<{
								rolsuper: boolean;
								rolbypassrls: boolean;
								relforcerowsecurity: boolean;
							}>({
								text: 'SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
								params: [],
							}),
					);

					if (!role) {
						throw new Error('Missing restricted fixture role');
					}

					expect(role.rolsuper).toBe(false);
					expect(role.rolbypassrls).toBe(false);

					if (tenancy === 'rls') {
						const [table] = await run((database) =>
							database.execute<{
								rolsuper: boolean;
								rolbypassrls: boolean;
								relforcerowsecurity: boolean;
							}>({
								text: "SELECT relforcerowsecurity FROM pg_class WHERE relname='users'",
								params: [],
							}),
						);

						if (!table) {
							throw new Error('Missing RLS fixture table');
						}

						expect(table.relforcerowsecurity).toBe(true);
					}

					const neighbor = await run(async (database) => {
						await database.execute({
							text: `INSERT INTO tenant (slug) VALUES (${database.dialect.placeholder(1)})`,
							params: ['one'],
						});
						await database.execute({
							text: `INSERT INTO tenant (slug) VALUES (${database.dialect.placeholder(1)})`,
							params: ['two'],
						});
						const neighbor = await selectedUsers(database).create(
							{ name: 'Neighbor' },
							{
								...emails.emailColumns('neighbor@example.test'),
								email_verified_at: new Date(),
								password: await hashPassword(password),
								is_admin: false,
								tenant_id: 1,
							},
						);

						await database.execute({
							text: "INSERT INTO workspace_memberships(tenant_id,user_id,role,status) VALUES(1,$1,'member','active')",
							params: [neighbor.get('id')],
						});

						return neighbor;
					});

					async function provision(userName: string, displayName: string, active: boolean) {
						return fetch(`${origin}/scim/v2/Users`, {
							method: 'POST',
							headers: {
								authorization: 'Bearer fixture-two',
								'content-type': 'application/scim+json',
							},
							body: JSON.stringify({
								schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
								userName,
								displayName,
								active,
							}),
						});
					}

					const provisioned = await provision('target@example.test', 'Original', true);

					expect(provisioned.status).toBe(201);
					const scimId = (await responseObject(provisioned)).id;

					if (typeof scimId !== 'string') {
						throw new Error('Missing provisioned SCIM resource identity');
					}

					const id = await run(async (database) => {
						const [directoryAccount] = await database.execute<{ user_id: number }>({
							text: 'SELECT user_id FROM auth_scim_profiles WHERE tenant_id = $1 AND id = $2',
							params: [2, scimId],
						});

						if (!directoryAccount) {
							throw new Error('Missing provisioned account');
						}

						const target = await selectedUsers(database).findOrFail(directoryAccount.user_id);

						const pepper = resolveTokenPepper(process.env);

						await target
							.set('email_verified_at', new Date())
							.set('password', await hashPassword(password))
							.set('mfa_enabled', true)
							.set(
								'mfa_recovery_codes',
								JSON.stringify(recoveryCodes.map((code) => hashRecoveryCode(code, pepper))),
							)
							.set('mfa_secret', protectMfaSecret(secret, createMfaSecretCodec(process.env)))
							.save();

						return directoryAccount.user_id;
					});

					const { bindingKey, providerKey } = enterpriseIdentityBinding(
						2,
						'oidc',
						JSON.stringify([issuer, 'fixture', 'fixture']),
						'fixture-target',
					);

					await admin.unsafe(
						'INSERT INTO auth_external_identities (binding_key, provider_key, workspace_id, user_id) VALUES ($1, $2, 2, $3)',
						[bindingKey, providerKey, id],
					);

					observedUserId = id;
					const memberships = await boot.invoke(
						{ kind: 'command', actor: { kind: 'system', policy: 'fixture.account-memberships' } },
						({ database, policy }: ExecutionPersistence) =>
							policy.run(database, { kind: 'identifier', identifier: id }, (db) =>
								db.execute({
									text: "SELECT tenant_id FROM workspace_memberships WHERE user_id = $1 AND status = 'active'",
									params: [id],
								}),
							),
					);

					expect(memberships).toEqual([{ tenant_id: 2 }]);
					const csrf = await jsonCsrfHeaders(origin);

					async function post(path: string, body: object | URLSearchParams, cookie = csrf.cookie) {
						const form = body instanceof URLSearchParams;

						const token = csrfCookieValue(cookie);

						if (!token) {
							throw new Error('Missing CSRF cookie');
						}

						if (form) {
							body.set('_token', token);
						}

						return fetch(`${origin}${path}`, {
							method: 'POST',
							redirect: 'manual',
							headers: {
								...csrf.headers,
								...workspace,
								cookie,
								'x-csrf-token': token,
								'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
								accept: form ? 'text/html' : 'application/json',
							},
							body: form ? body : JSON.stringify(body),
						});
					}

					async function authStatus(cookie?: string, bearer?: string, basic = false) {
						const response = await fetch(`${origin}/api/user`, {
							headers: {
								...workspace,
								...(cookie ? { cookie } : {}),
								...(bearer
									? { authorization: `Bearer ${bearer}` }
									: basic
										? {
												authorization: `Basic ${Buffer.from(`target@example.test:${password}`).toString('base64')}`,
												'x-mfa-code': nextProof(),
											}
										: {}),
							},
						});

						await response.text();

						return response.status;
					}

					async function credentials() {
						const session = await post('/api/v1/auth/login', {
							email: 'target@example.test',
							password,
							mfa_code: nextProof(),
						});

						expect(session.status).toBe(200);
						expect(await session.json()).toEqual({ ok: true });
						const response = await post('/api/v1/auth/tokens', {
							email: 'target@example.test',
							password,
							mfa_code: nextProof(),
						});

						expect(response.status).toBe(200);
						const token = await responseToken(response);

						const cookie = mergeCookies(session, csrf.cookie);

						return { cookie, token };
					}

					async function statuses(proofs: Awaited<ReturnType<typeof credentials>>) {
						return [await authStatus(proofs.cookie), await authStatus(undefined, proofs.token)];
					}

					async function scim(active: boolean, token = 'fixture-two', extra: unknown[] = []) {
						const response = await fetch(`${origin}/scim/v2/Users/${scimId}`, {
							method: 'PATCH',
							headers: {
								authorization: `Bearer ${token}`,
								'content-type': 'application/scim+json',
							},
							body: JSON.stringify({
								schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
								Operations: [{ op: 'replace', path: 'active', value: active }, ...extra],
							}),
						});

						const body = await responseObject(response);

						return { status: response.status, body };
					}

					const read = () => run((database) => selectedUsers(database).findOrFail(id));

					async function sso() {
						const begin = await fetch(`${origin}/auth/oidc`, {
							redirect: 'manual',
							headers: workspace,
						});

						expect(begin.status).toBe(302);
						const location = new URL(begin.headers.get('location') ?? '');

						const nonce = location.searchParams.get('nonce') ?? '';

						challenges.set(nonce, location.searchParams.get('code_challenge') ?? '');
						const cookie = mergeCookies(begin);

						await begin.text();

						return fetch(
							`${origin}/auth/oidc/callback?code=${nonce}&state=${encodeURIComponent(location.searchParams.get('state') ?? '')}`,
							{ redirect: 'manual', headers: { ...workspace, cookie } },
						);
					}

					const initialSso = await sso();

					expect(initialSso.status).toBe(302);
					expect(initialSso.headers.get('location')).toBe('/login/mfa');
					const pendingSso = mergeCookies(initialSso, csrf.cookie);

					await initialSso.text();

					const initial = await credentials();

					expect(await statuses(initial)).toEqual([200, 200]);
					expect(await authStatus(undefined, undefined, true)).toBe(200);
					const pendingResponse = await post(
						'/login',
						new URLSearchParams({ email: 'target@example.test', password }),
					);

					expect(pendingResponse.status).toBe(302);
					expect(pendingResponse.headers.get('location')).toBe('/login/mfa');
					const pending = mergeCookies(pendingResponse, csrf.cookie);

					await pendingResponse.text();
					for (const cookie of [pending, pendingSso]) {
						const challenge = await fetch(`${origin}/login/mfa`, {
							redirect: 'manual',
							headers: { ...workspace, cookie },
						});

						expect(challenge.status).toBe(200);
						expect(await challenge.text()).toContain('name="code"');
					}

					const confirmation = await post(
						'/confirm-password',
						new URLSearchParams({ password }),
						initial.cookie,
					);

					expect(confirmation.status).toBe(302);
					const confirmed = mergeCookies(confirmation, initial.cookie);

					await confirmation.text();
					expect((await scim(false, 'fixture-one')).status).toBe(404);
					expect((await read()).get('auth_version')).toBe(0);
					// No partial mutation when a later PATCH operation is invalid.
					expect(
						(await scim(false, 'fixture-two', [{ op: 'remove', path: 'active' }])).status,
					).toBe(400);
					expect((await read()).get('auth_version')).toBe(0);
					expect(await statuses(initial)).toEqual([200, 200]);

					// Fail credential deletion after the status/epoch writes: every effect must roll back.
					await admin.unsafe(
						"CREATE FUNCTION reject_account_session_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected credential delete failure'; END $$",
					);
					await admin.unsafe(
						`CREATE TRIGGER reject_account_session_delete BEFORE DELETE ON sessions FOR EACH ROW WHEN (OLD.user_id=${id}) EXECUTE FUNCTION reject_account_session_delete()`,
					);

					try {
						expect(await scim(false)).toMatchObject({
							status: 503,
							body: { status: '503', detail: 'Provisioning is temporarily unavailable.' },
						});
					} finally {
						await admin.unsafe('DROP TRIGGER reject_account_session_delete ON sessions');
						await admin.unsafe('DROP FUNCTION reject_account_session_delete()');
					}
					expect((await read()).get('auth_version')).toBe(0);
					expect(await statuses(initial)).toEqual([200, 200]);
					reject = true;
					try {
						expect(await scim(false)).toMatchObject({
							status: 503,
							body: { status: '503', detail: 'Provisioning is temporarily unavailable.' },
						});
					} finally {
						reject = false;
					}
					expect((await read()).get('auth_version')).toBe(0);
					expect(await statuses(initial)).toEqual([200, 200]);
					expect((await scim(false)).body.active).toBe(false);
					expect((await read()).get('auth_version')).toBe(1);
					expect(await statuses(initial)).toEqual([401, 401]);
					const disabledSso = await sso();

					expect(disabledSso.status).toBe(403);
					expect(disabledSso.headers.get('content-type')).toContain('application/json');
					await disabledSso.text();
					expect(await authStatus(undefined, undefined, true)).toBe(401);
					expect(
						(
							await post('/api/v1/auth/login', {
								email: 'target@example.test',
								password,
								mfa_code: generateTotp(secret),
							})
						).status,
					).toBe(422);
					expect(
						(
							await post('/api/v1/auth/tokens', {
								email: 'target@example.test',
								password,
								mfa_code: generateTotp(secret),
							})
						).status,
					).toBe(422);
					expect((await scim(false)).status).toBe(200);
					expect((await read()).get('auth_version')).toBe(1);
					expect((await scim(true)).body.active).toBe(true);
					expect((await read()).get('auth_version')).toBe(2);
					expect(await statuses(initial)).toEqual([401, 401]);
					for (const oldPending of [pending, pendingSso]) {
						const staleMfa = await post(
							'/login/mfa',
							new URLSearchParams({ code: generateTotp(secret) }),
							oldPending,
						);

						expect(staleMfa.status).toBe(302);
						expect(staleMfa.headers.get('location')).toBe('/login');
						await staleMfa.text();
					}

					const fresh = await credentials();

					expect(await statuses(fresh)).toEqual([200, 200]);
					// A pre-suspension password-confirmation proof cannot authorize a new session.
					const oldConfirm = confirmed
						.split(';')
						.filter((value) => value.includes('password_confirmed'));

					expect(oldConfirm).toHaveLength(1);
					const staleConfirm = `${fresh.cookie};${oldConfirm.join(';')}`;

					const mfaSetup = await post(
						'/account/mfa',
						new URLSearchParams({ secret, code: generateTotp(secret) }),
						staleConfirm,
					);

					expect(mfaSetup.status).toBe(302);
					expect(mfaSetup.headers.get('location')).toContain('/confirm-password');
					await mfaSetup.text();
					// Hold the same official account lock used by issuance and SCIM. The epoch
					// changes before the queued login is admitted, so it must use fresh state.
					let entered = () => {};

					const ready = new Promise<void>((resolve) => {
						entered = resolve;
					});

					const held = new Promise<void>((resolve) => {
						release = resolve;
					});

					blocked = run((database, policy) =>
						emails.runWithLockedAuthUser({ database, policy }, id, async () => {
							entered();
							await held;
						}),
					);
					await ready;
					let completed = false;

					const disable = scim(false).then((result) => {
						completed = true;

						return result;
					});

					concurrent.push(disable);

					async function waitForAccountWriters(expected: number): Promise<number> {
						const deadline = Date.now() + 5000;

						let waiting = 0;

						do {
							const [row] = await admin.unsafe(
								"SELECT COUNT(*)::int AS waiting FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%users%FOR UPDATE%'",
							);

							waiting = Number(row?.waiting);

							if (waiting >= expected || completed) {
								break;
							}

							await Bun.sleep(10);
						} while (Date.now() < deadline);

						return waiting;
					}

					expect(await waitForAccountWriters(1)).toBe(1);

					expect(completed).toBe(false);
					const racingLogin = post('/api/v1/auth/tokens', {
						email: 'target@example.test',
						password,
						mfa_code: nextProof(),
					});

					concurrent.push(racingLogin);
					expect(await waitForAccountWriters(2)).toBe(2);
					release();
					await blocked;
					blocked = undefined;
					expect((await disable).status).toBe(200);
					const raced = await racingLogin;

					expect([200, 422]).toContain(raced.status);
					const racedToken = raced.status === 200 ? await responseToken(raced) : undefined;

					if (racedToken) {
						expect(await authStatus(undefined, racedToken)).toBe(401);
					}

					await raced.text().catch(() => {});
					expect((await read()).get('auth_version')).toBe(3);
					expect((await scim(true)).status).toBe(200);
					expect(await statuses(fresh)).toEqual([401, 401]);

					if (racedToken) {
						expect(await authStatus(undefined, racedToken)).toBe(401);
					}

					await run(async (database) => {
						expect((await selectedUsers(database).findOrFail(neighbor.get('id'))).get('name')).toBe(
							'Neighbor',
						);
					});
					const created = await provision('inactive@example.test', 'Inactive', false);

					expect(created.status).toBe(201);
					expect(
						created.headers.getSetCookie().some((value) => value.startsWith('strata_session=')),
					).toBe(false);
					const inactiveBody = await responseObject(created);

					expect(inactiveBody.active).toBe(false);
					expect(inactiveBody.token).toBeUndefined();
					expect(
						(await Promise.all([scim(false), scim(false)])).map((result) => result.status),
					).toEqual([200, 200]);
					expect((await read()).get('auth_version')).toBe(5);
					expect(
						(await Promise.all([scim(true), scim(true)])).map((result) => result.status),
					).toEqual([200, 200]);
					expect((await read()).get('auth_version')).toBe(6);
					await run(async (database) => {
						const inactive = await selectedUsers(database)
							.where(emails.emailWhere('inactive@example.test'))
							.first();

						if (!inactive) {
							throw new Error('Missing inactive fixture user');
						}

						expect(inactive.get('is_active')).toBe(false);
						expect(inactive.get('auth_version')).toBe(0);
					});
				} finally {
					release();
					await blocked?.catch(() => {});
					await Promise.allSettled(concurrent);
					idp?.stop(true);
					await command?.context.dispose();
					await boot.context.dispose();
				}
			}),
		60000,
	);
}

for (const tenancy of ['rls'] as const) {
	test(
		`generated postgres ${tenancy} password verification releases reads and resets invalidate all sibling tokens atomically`,
		async () =>
			withApp(tenancy, async (app, admin) => {
				const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

				const { User, fixtureObserverService } = await import(join(app, 'src/models/User.ts'));

				const { accounts } = await import(join(app, 'src/bootstrap/createApp.ts'));

				const { default: authConfig, workspaceGrants } = await import(
					join(app, 'src/config/auth.ts')
				);

				// The framework account services of the installed package, as the app composes them.
				const { createAccountServices } = await import(
					Bun.resolveSync('@getstrata/bootstrap/auth/accounts', app)
				);

				const emails = await accountEmails(app);

				const boot = await bootstrapApp({
					mode: 'command',
					services: [fixtureObserverService({})],
				});

				const invoke = <T>(work: (ports: ExecutionPersistence) => T | Promise<T>): Promise<T> =>
					boot.invoke(
						{ kind: 'command', actor: { kind: 'system', policy: 'fixture.password-workflow' } },
						work,
					);

				const setup = <T>(work: (database: SelectedSession) => T | Promise<T>): Promise<T> =>
					(tenancy === 'rls' ? boot.operations : boot.invoke)(
						{ kind: 'command', actor: { kind: 'system', policy: 'fixture.password-setup' } },
						({ database }: ExecutionPersistence) => work(database),
					);

				const password = 'Workflow!Password123';

				const hash = await hashPassword(password);

				const mails: Array<{ body: string }> = [];

				const resets: unknown[] = [];

				const capture = (_message: string, context?: Record<string, unknown>) => {
					if (context?.event === 'auth.password-reset') {
						resets.push(context.outcome);
					}
				};

				// Reset deliveries not yet awaited; concurrent requests each add their own.
				const deliveries: Promise<void>[] = [];

				let dispatches = 0;

				let dispatch: (
					tenantId: number,
					work: (ports: ExecutionPersistence) => Promise<void>,
				) => void = () => {
					throw new Error('Unexpected password reset dispatch');
				};

				const mail = { send: async (message: { body: string }) => void mails.push(message) };

				const services = createAccountServices(
					{
						environment: { ...process.env, APP_URL: 'http://app.test' },
						production: false,
						allowDevHeaders: false,
						jwtSecret: 'workflow-jwt-secret-at-least-32-characters',
						sessionSecret: process.env.SESSION_SECRET,
						signatureSecret: 'workflow-signature-secret-at-least-32-characters',
						readSession: () => null,
						abilities: { admin: ['*'], member: [] },
						roleAbilities: () => [],
						credentialAdmission: async () => undefined,
						authEvents: new AuthEvents({ info: capture, warn: capture }),
						mail,
						runInTenant: async () => {},
						dispatchPasswordReset: (
							tenantId: number,
							work: (ports: ExecutionPersistence) => Promise<void>,
						) => dispatch(tenantId, work),
					},
					{ ...authConfig, serverViews: true, tenantTable: true, workspaceGrants },
					accounts,
				);

				const workflows = services.workflows;

				try {
					const [target, neighbor] = await setup(async (database) => {
						await database.execute({
							text: "INSERT INTO tenant (slug) VALUES ('one'), ('two')",
							params: [],
						});

						return Promise.all(
							[1, 2].map((tenant_id) =>
								database.model(User).create(
									{},
									{
										name: 'Member',
										...emails.emailColumns(`workflow${tenant_id}@example.test`),
										password: hash,
										tenant_id,
										is_admin: false,
									},
								),
							),
						);
					});

					if (!target || !neighbor) {
						throw new Error('Missing workflow fixtures');
					}

					const id = Number(target.get('id'));

					const neighborId = Number(neighbor.get('id'));

					const stored = String(target.get('email'));

					const email = emails.revealEmail(stored);

					const login = () =>
						invoke((ports) =>
							workflows.withPasswordAccount(
								ports,
								email,
								password,
								(record: unknown, child: unknown, verification: unknown) =>
									workflows.authenticatePassword(child, record, password, undefined, verification),
							),
						);

					// The actual password verification boundary must hold neither the lookup transaction nor its row.
					const assertReleased = async () => {
						const [open] = await admin.unsafe(
							"SELECT count(*) AS count FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend' AND usename=$1 AND pid<>pg_backend_pid() AND xact_start IS NOT NULL",
							[decodeURIComponent(new URL(runtimeSource ?? '').username)],
						);

						expect(Number(open?.count)).toBe(0);
					};

					const verify = Bun.password.verify.bind(Bun.password);

					for (const mutation of [
						'UPDATE users SET is_active=false WHERE id=$1',
						"UPDATE users SET is_active=true,password='changed-hash' WHERE id=$1",
					]) {
						let checked = false;

						const spy = spyOn(Bun.password, 'verify').mockImplementation(async (plain, stored) => {
							if (plain === password) {
								checked = true;
								await assertReleased();
								await admin.begin(async (transaction) => {
									await transaction.unsafe("SET LOCAL lock_timeout='1s'");
									await transaction.unsafe(mutation, [id]);
								});
							}

							return verify(plain, stored);
						});

						try {
							expect(await login()).toMatchObject({
								ok: false,
								error: mutation.includes('password=') ? 'invalid_credentials' : 'account_inactive',
							});
							expect(checked).toBe(true);
						} finally {
							spy.mockRestore();
						}
					}

					await admin.unsafe('UPDATE users SET password=$1 WHERE id=$2', [hash, id]);
					expect(await login()).toMatchObject({ ok: true });

					// Timing parity: a missing email performs the same scoped transactions and reads as a
					// wrong password for a registered one. Trace each policy scope and its model reads.
					const traceLogin = async (address: string) => {
						const trace: string[] = [];

						const result = await invoke((ports) => {
							const policy: ScopedPolicy = {
								run: (selected, scope, work) =>
									ports.policy.run(selected, scope, (child) => {
										const index =
											trace.push(
												`${scope.kind}:${typeof (scope.kind === 'identifier' ? scope.identifier : scope.tenantId)}`,
											) - 1;

										const counted = new Proxy(child, {
											get(target, property) {
												const value: unknown = Reflect.get(target, property, target);

												if (property === 'model') {
													trace[index] += ':model';
												}

												return typeof value === 'function' ? value.bind(target) : value;
											},
										});

										return work(counted);
									}),
							};

							return workflows.withPasswordAccount(
								{ ...ports, policy },
								address,
								'Wrong!Password123',
								(record: unknown, child: unknown, verification: unknown) =>
									workflows.authenticatePassword(
										child,
										record,
										'Wrong!Password123',
										undefined,
										verification,
									),
							);
						});

						return { trace, result };
					};

					const registered = await traceLogin(email);

					const unknown = await traceLogin('nobody-registered@example.test');

					expect(registered.result).toMatchObject({ ok: false, error: 'invalid_credentials' });
					expect(unknown.result).toMatchObject({ ok: false, error: 'invalid_credentials' });
					expect(registered.trace).toEqual(['identifier:string:model', 'identifier:number:model']);
					expect(unknown.trace).toEqual(registered.trace);

					dispatch = (tenantId, work) => {
						dispatches++;
						deliveries.push(
							boot.invoke(
								{
									kind: 'command',
									tenant: { id: tenantId },
									actor: { kind: 'system', policy: 'fixture.password-delivery' },
								},
								work,
								{ drainOnStop: true },
							),
						);
					};

					const issue = async (userId: number) => {
						const dispatched = dispatches;

						await invoke((ports) =>
							workflows.requestPasswordReset(
								{ ...ports, established: { tenant: { id: userId === id ? 1 : 2 } } },
								new Request('http://app.test/forgot-password'),
								userId === id ? email : emails.revealEmail(String(neighbor.get('email'))),
								{ link: '/reset-password' },
							),
						);
						expect(dispatches).toBeGreaterThan(dispatched);
						await Promise.all(deliveries.splice(0));
					};

					const reset = (request: Request) =>
						invoke(async (ports) => {
							const outcome = await workflows.resetPassword(
								{ ...ports, established: { tenant: { id: 1 } } },
								request,
								{
									email: new URL(request.url).searchParams.get('email'),
									password: 'Replacement!Password123',
								},
							);

							return outcome.status === 'reset';
						});

					const request = () => {
						const link = mails.at(-1)?.body.trim().split('\n').at(-1);

						if (!link) {
							throw new Error('Missing reset mail link');
						}

						return new Request(link);
					};

					const resend = () =>
						invoke((ports) =>
							workflows.sendVerification(
								{ ...ports, established: { tenant: { id: 1 } } },
								new Request('http://app.test/email/verification-notification'),
								{ id, authVersion: 0 },
								{ link: '/email/verify' },
							),
						);

					const verifyLink = (link: Request) =>
						invoke(async (ports) => {
							const outcome = await workflows.verifyEmail(
								{
									...ports,
									established: { tenant: { id: 1 }, auth: { user: null, credentialSource: null } },
								},
								link,
							);

							if (outcome.status === 'verified') {
								expect(outcome.matchesBrowserSession).toBe(false);
							}

							return outcome.status === 'verified';
						});

					// The insert must succeed and the deferred trigger must fail at COMMIT.
					// Sending before the outer commit would leak both invalid links.
					await admin.unsafe(
						"CREATE FUNCTION reject_proof() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'proof rollback' USING ERRCODE='23514'; END $$",
					);
					await admin.unsafe(
						'CREATE CONSTRAINT TRIGGER reject_proof AFTER INSERT ON auth_one_time_tokens DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_proof()',
					);
					try {
						for (const send of [resend, () => issue(id)]) {
							await expect(send()).rejects.toMatchObject({
								code: 'DATABASE_TRANSACTION_FAILED',
								data: 'rolled-back',
								result: { ok: true },
							});
							expect(mails).toHaveLength(0);
							expect(
								await admin.unsafe('SELECT id FROM auth_one_time_tokens WHERE user_id=$1', [id]),
							).toHaveLength(0);
						}
					} finally {
						await admin.unsafe('DROP TRIGGER reject_proof ON auth_one_time_tokens');
						await admin.unsafe('DROP FUNCTION reject_proof()');
					}

					// Authenticated verification must still surface post-commit delivery failures.
					const delivery = spyOn(mail, 'send').mockRejectedValueOnce(
						Object.assign(new Error('private SMTP details'), { code: 'ECONNREFUSED' }),
					);

					try {
						await expect(resend()).rejects.toMatchObject({
							code: 'DATABASE_POST_COMMIT_FAILED',
							data: 'committed',
							failedObservers: [
								{
									cause: {
										message: 'Mail delivery is unavailable. Try again later.',
										codes: ['ECONNREFUSED'],
									},
								},
							],
						});
					} finally {
						delivery.mockRestore();
					}

					await resend();
					const superseded = request();

					await resend();
					const current = request();

					expect(await verifyLink(superseded)).toBe(false);
					await admin.unsafe("UPDATE users SET email='new@example.test' WHERE id=$1", [id]);
					expect(await verifyLink(current)).toBe(false);
					await admin.unsafe('UPDATE users SET email=$1 WHERE id=$2', [stored, id]);
					await resend();
					const latest = request();

					expect(await verifyLink(latest)).toBe(true);
					expect(await verifyLink(latest)).toBe(false);
					const delivered = mails.length;

					await resend();
					expect(mails).toHaveLength(delivered);

					await issue(neighborId);
					await Promise.all([issue(id), issue(id)]);
					const [issued] = await admin.unsafe(
						"SELECT count(*) AS count FROM auth_one_time_tokens WHERE user_id=$1 AND purpose='password_reset'",
						[id],
					);

					expect(Number(issued?.count)).toBe(1);
					await issue(id);
					const first = request();

					await issue(id);
					const second = request();

					expect(await reset(first)).toBe(false);
					const count = async (userId: number) => {
						const [row] = await admin.unsafe(
							"SELECT count(*) AS count FROM auth_one_time_tokens WHERE user_id=$1 AND purpose='password_reset'",
							[userId],
						);

						return Number(row?.count);
					};

					expect(await count(id)).toBe(1);
					expect(await count(neighborId)).toBe(1);
					await admin.unsafe(
						"INSERT INTO auth_one_time_tokens (purpose,user_id,token_hash,expires_at) SELECT purpose,user_id,'sibling-hash',expires_at FROM auth_one_time_tokens WHERE user_id=$1 AND purpose='password_reset' LIMIT 1",
						[id],
					);
					await admin.unsafe(
						"CREATE FUNCTION reject_password_workflow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture rollback'; END $$",
					);
					await admin.unsafe(
						`CREATE TRIGGER reject_password_workflow BEFORE UPDATE OF password ON users FOR EACH ROW WHEN (OLD.id=${id}) EXECUTE FUNCTION reject_password_workflow()`,
					);
					try {
						await expect(reset(second)).rejects.toBeDefined();
					} finally {
						await admin.unsafe('DROP TRIGGER reject_password_workflow ON users');
						await admin.unsafe('DROP FUNCTION reject_password_workflow()');
					}
					expect(await count(id)).toBe(2);
					const hashNative = Bun.password.hash.bind(Bun.password);

					const hashSpy = spyOn(Bun.password, 'hash').mockImplementation(async (plain, options) => {
						await assertReleased();

						return hashNative(plain, options);
					});

					try {
						expect(await reset(second)).toBe(true);
						expect(hashSpy).toHaveBeenCalledTimes(1);
					} finally {
						hashSpy.mockRestore();
					}
					expect(await count(id)).toBe(0);
					expect(await count(neighborId)).toBe(1);
					expect(await reset(second)).toBe(false);
					expect(resets).toEqual(['denied', 'success', 'denied']);
				} finally {
					await boot.context.dispose();
				}
			}),
		60000,
	);
}

test(
	'generated password recovery stays neutral during a post-commit SMTP outage',
	async () =>
		withApp('rls', async (app, admin) => {
			const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });

			const port = listener.port;

			listener.stop(true);
			Object.assign(process.env, {
				LOGIN_RATE_LIMIT_PER_WINDOW: '2',
				MAIL_DRIVER: 'smtp',
				MAIL_HOST: '127.0.0.1',
				MAIL_PORT: String(port),
				MAIL_FROM: 'sender@example.test',
				MAIL_USERNAME: '',
				MAIL_PASSWORD: '',
				MAIL_SECURE: 'false',
				MAIL_ALLOW_INSECURE_LOCAL: 'true',
			});
			const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

			const { fixtureObserverService } = await import(join(app, 'src/models/User.ts'));

			const logs: string[] = [];

			const delivered = Promise.withResolvers<void>();

			let failuresObserved = 0;

			const { value: boot, origin } = await bootOnFreePort(async (port) =>
				bootstrapApp({
					migrate: false,
					mode: 'http',
					server: { port, native: { hostname: '127.0.0.1' } },
					services: [fixtureObserverService({})],
					logging: {
						sink: {
							write(line: string) {
								logs.push(line);

								if (
									line.includes('Password reset mail delivery failed') &&
									++failuresObserved === 2
								) {
									delivered.resolve();
								}
							},
						},
					},
				}),
			);

			const known = 'known@example.test';

			const missing = 'missing@example.test';

			try {
				await admin.unsafe("INSERT INTO tenant (slug) VALUES ('one')");
				const { email: storedKnown, email_lookup: knownLookup } = (
					await accountEmails(app)
				).emailColumns(known);

				await admin.unsafe(
					"INSERT INTO users (tenant_id, name, email, email_lookup, password, is_admin) VALUES (1, 'Target', $1, $2, $3, false)",
					[storedKnown, knownLookup, await hashPassword('Initial!Password123')],
				);
				const csrf = await jsonCsrfHeaders(origin);

				const submit = (email: string, browser: boolean) =>
					fetch(origin + (browser ? '/forgot-password' : '/api/v1/auth/forgot-password'), {
						method: 'POST',
						redirect: 'manual',
						headers: {
							...csrf.headers,
							'content-type': browser ? 'application/x-www-form-urlencoded' : 'application/json',
							accept: browser ? 'text/html' : 'application/json',
						},
						body: browser
							? new URLSearchParams({ email, _token: csrf.token })
							: JSON.stringify({ email }),
					});

				for (const email of [missing, known]) {
					const api = await submit(email, false);

					expect(api.status).toBe(200);
					expect(await api.json()).toEqual({ ok: true });
					const browser = await submit(email, true);

					expect(browser.status).toBe(302);
					expect(browser.headers.get('location')).toBe('/forgot-password');

					if (email === known) {
						await delivered.promise;
					}

					expect(
						await admin.unsafe(
							"SELECT id FROM auth_one_time_tokens WHERE purpose='password_reset'",
						),
					).toHaveLength(email === known ? 1 : 0);
				}

				expect((await submit(known, false)).status).toBe(429);
				expect((await submit(missing, true)).status).toBe(429);
			} finally {
				await boot.context.dispose();
			}
			const failures = logs.filter((line) => line.includes('Password reset mail delivery failed'));

			expect(failures).toHaveLength(2);
			for (const line of failures) {
				expect(line).toContain('SMTP_CONNECTION_FAILED');
				expect(line).not.toContain(known);
				expect(line).not.toContain('reset-password?');
			}
		}),
	60000,
);

test(
	'generated auth denies a stored account whose state is missing, without a 500 or an existence signal',
	async () =>
		withApp('rls', async (app, admin) => {
			Object.assign(process.env, { LOGIN_RATE_LIMIT_PER_WINDOW: '1000' });
			const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

			const { fixtureObserverService } = await import(join(app, 'src/models/User.ts'));

			const { value: boot, origin } = await bootOnFreePort(async (port) =>
				bootstrapApp({
					migrate: false,
					mode: 'http',
					server: { port, native: { hostname: '127.0.0.1' } },
					services: [fixtureObserverService({})],
				}),
			);

			const password = 'Initial!Password123';

			const emails = await accountEmails(app);

			const statuses: number[] = [];

			const createAccount = async (email: string, active = true) => {
				const { email: stored, email_lookup: lookup } = emails.emailColumns(email);

				const [row] = await admin.unsafe(
					'INSERT INTO users (tenant_id, name, email, email_lookup, password, is_admin, is_active, email_verified_at) VALUES (1, $1, $2, $3, $4, false, $5, now()) RETURNING id',
					['Fixture', stored, lookup, await hashPassword(password), active],
				);

				return Number(row.id);
			};

			try {
				await admin.unsafe("INSERT INTO tenant (slug) VALUES ('one')");
				const csrf = await jsonCsrfHeaders(origin);

				const send = async (path: string, init: RequestInit) => {
					const response = await fetch(`${origin}${path}`, { redirect: 'manual', ...init });

					statuses.push(response.status);

					return response;
				};

				const post = (path: string, body: Record<string, string>, html = false) =>
					send(path, {
						method: 'POST',
						headers: {
							...csrf.headers,
							'content-type': html ? 'application/x-www-form-urlencoded' : 'application/json',
							accept: html ? 'text/html' : 'application/json',
						},
						body: html
							? new URLSearchParams({ ...body, _token: csrf.token })
							: JSON.stringify(body),
					});

				/** Status, body and whether a credential was set: what a client can observe. */
				const observe = async (response: Promise<Response>) => {
					const settled = await response;

					const text = await settled.text();

					return {
						status: settled.status,
						location: settled.headers.get('location'),
						body: settled.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null,
						session: settled.headers
							.getSetCookie()
							.some((cookie) => /_session=[^;]/.test(cookie) && !/Max-Age=0/.test(cookie)),
					};
				};

				const login = (email: string, secret = password) =>
					observe(post('/api/v1/auth/login', { email, password: secret }));

				const htmlLogin = (email: string, secret = password) =>
					observe(post('/login', { email, password: secret }, true));

				const issue = (email: string, secret = password) =>
					observe(post('/api/v1/auth/tokens', { email, password: secret }));

				const user = async (headers: Record<string, string>) =>
					(await send('/api/user', { headers })).status;

				const basic = (email: string) =>
					`Basic ${Buffer.from(`${email}:${password}`).toString('base64')}`;

				const deactivated = 'deactivated@example.test';

				await createAccount(deactivated, false);

				for (const state of [
					{
						name: 'missing status',
						column: 'is_active',
						restore: 'UPDATE users SET is_active = TRUE WHERE is_active IS NULL',
					},
					{
						name: 'missing epoch',
						column: 'auth_version',
						restore: 'UPDATE users SET auth_version = 0 WHERE auth_version IS NULL',
					},
				]) {
					const email = `${state.column.replace('_', '-')}@example.test`;

					const id = await createAccount(email);

					// Credentials issued while the account was valid: a browser session and a token.
					const signedIn = await post('/api/v1/auth/login', { email, password });

					expect(signedIn.status).toBe(200);
					await signedIn.text();
					const cookie = mergeCookies(signedIn, csrf.cookie);

					const issued = await post('/api/v1/auth/tokens', { email, password });

					expect(issued.status).toBe(200);
					const token = await responseToken(issued);

					expect(await user({ cookie })).toBe(200);
					expect(await user({ authorization: `Bearer ${token}` })).toBe(200);

					await admin.unsafe(`ALTER TABLE users ALTER COLUMN ${state.column} DROP NOT NULL`);
					try {
						// Without triggers, as a custom directory or a bad write would leave the row.
						await admin.begin(async (transaction) => {
							await transaction.unsafe('SET LOCAL session_replication_role = replica');
							await transaction.unsafe(`UPDATE users SET ${state.column} = NULL WHERE id = $1`, [
								id,
							]);
						});

						// Existing credentials authenticate no one, exactly like a forged credential.
						expect(await user({ cookie })).toBe(401);
						expect(await user({ authorization: `Bearer ${token}` })).toBe(401);
						expect(await user({ authorization: 'Bearer strp_forged' })).toBe(401);
						expect(await user({ authorization: basic(email) })).toBe(
							await user({ authorization: basic('unknown@example.test') }),
						);

						// A wrong password reads exactly as an unknown account does.
						expect(await login(email, 'Wrong!Password123')).toEqual(
							await login('unknown@example.test', 'Wrong!Password123'),
						);
						expect(await htmlLogin(email, 'Wrong!Password123')).toEqual(
							await htmlLogin('unknown@example.test', 'Wrong!Password123'),
						);

						// The right password reads exactly as a deactivated account does, and issues nothing.
						const denied = await login(email);

						expect(denied).toEqual({
							status: 422,
							location: null,
							body: { error: 'account_inactive' },
							session: false,
						});
						expect(denied).toEqual(await login(deactivated));
						expect(await htmlLogin(email)).toEqual(await htmlLogin(deactivated));
						expect((await htmlLogin(email)).session).toBe(false);
						expect(await issue(email)).toEqual(await issue(deactivated));
						expect((await issue(email)).status).toBe(422);

						// Recovery stays neutral and writes no link.
						const forgot = await observe(post('/api/v1/auth/forgot-password', { email }));

						expect(forgot).toEqual(
							await observe(
								post('/api/v1/auth/forgot-password', { email: 'unknown@example.test' }),
							),
						);
						expect(forgot.status).toBe(200);
						expect(
							await admin.unsafe(
								"SELECT id FROM auth_one_time_tokens WHERE purpose = 'password_reset' AND user_id = $1",
								[id],
							),
						).toHaveLength(0);
					} finally {
						await admin.unsafe(state.restore);
						await admin.unsafe(`ALTER TABLE users ALTER COLUMN ${state.column} SET NOT NULL`);
					}
				}

				expect(statuses).not.toContain(500);
			} finally {
				await boot.context.dispose();
			}
		}),
	60000,
);
