import { afterEach, expect } from 'bun:test';
import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQL } from 'bun';

import type { BootstrappedApp } from '#bootstrap/application';
import { oidcAccessTokenHash } from '#core/auth/oauth/oidcIdToken';

import { generateProject, resolveTemplateRoot } from '../../packages/create-strata/src/generate.ts';
import { encryptAccountEmails, loadGeneratedApp } from '../../scripts/generated-app';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { emailCipher } from '../helpers/emailCipher';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { bootOnFreePort } from '../helpers/freePort.ts';
import { postgresAdminTest } from '../helpers/infrastructure';
import { jsonCsrfHeaders, mergeCookies } from '../helpers/jsonCsrf';
import { createOperationsRole } from '../helpers/operationsRole';
import { fixtureLayers, parseFixtureArgs } from '../helpers/starterFixture.ts';
import {
	installGeneratedAppDependencies,
	repoRoot,
	useRepositoryPackages,
} from '../unit/cli/helpers';

const original = { ...process.env };

const keyring = encryptionKeyring('b'.repeat(64));

afterEach(() => {
	process.chdir(repoRoot);
	for (const key of Object.keys(process.env)) {
		if (!(key in original)) {
			delete process.env[key];
		}
	}

	Object.assign(process.env, original);
});

type SecurityEvent = { event: string; outcome: string; mechanism: string };

interface IdentityApp {
	readonly app: string;
	readonly admin: SQL;
	/** Boots the HTTP app with the current process environment; the test disposes it. */
	boot(): Promise<{ http: BootstrappedApp; origin: string }>;
	/** Security events logged by every app this fixture booted, in order. */
	readonly events: SecurityEvent[];
	/** Signs in through the fake OIDC provider, which asserts `email` as verified. */
	sso(origin: string, identity: { subject: string; email: string }): Promise<Response>;
	/** Turn `encryptEmail` on, and load the application as it is then. */
	encryptEmails(): ReturnType<typeof loadGeneratedApp>;
}

/** A generated RLS app with SCIM and OIDC, migrated into its own database, and a fake IdP. */
async function withIdentityApp(work: (fixture: IdentityApp) => Promise<void>) {
	const adminSource = original.MIGRATION_DATABASE_URL;

	const runtimeSource = original.RLS_TEST_DATABASE_URL ?? original.APP_DATABASE_URL;

	if (!adminSource || !runtimeSource) {
		throw new Error('Dedicated Postgres roles required.');
	}

	const root = await mkdtemp(join(tmpdir(), 'strata-identity-'));

	const name = `identity_${crypto.randomUUID().replaceAll('-', '')}`;

	const control = new SQL(postgresUrlOptions(adminSource));

	let admin: SQL | undefined;

	let created = false;

	let operations: Awaited<ReturnType<typeof createOperationsRole>> | undefined;

	const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

	const challenges = new Map<string, { verifier: string; subject: string; email: string }>();

	let issuer = '';

	const idp: ReturnType<typeof Bun.serve> = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		async fetch(request: Request): Promise<Response> {
			const url = new URL(request.url);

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
						{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256', use: 'sig' },
					],
				});
			}

			const form = await request.formData(),
				code = String(form.get('code'));

			const verifier = createHash('sha256')
				.update(String(form.get('code_verifier')))
				.digest('base64url');

			const identity = challenges.get(code);

			if (url.pathname !== '/token' || identity?.verifier !== verifier) {
				return new Response('rejected', { status: 400 });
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
					sub: identity.subject,
					email: identity.email,
					email_verified: true,
					name: 'Identity Provider User',
					nonce: code,
					at_hash: oidcAccessTokenHash('fixture-access'),
					iat: now,
					exp: now + 300,
				}),
			).toString('base64url');

			const input = `${header}.${payload}`;

			const signature = createSign('RSA-SHA256').update(input).sign(privateKey, 'base64url');

			return Response.json({ access_token: 'fixture-access', id_token: `${input}.${signature}` });
		},
	});

	issuer = idp.url.origin;

	try {
		const app = join(root, 'app');

		generateProject({
			projectName: 'app',
			targetDir: app,
			layers: fixtureLayers(
				parseFixtureArgs([
					'app',
					'--frontend=react',
					'--tenancy=rls',
					'--scim',
					'--oidc',
					'--api-tokens',
					'--registration',
					'--yes',
				]),
			),
			templateRoot: resolveTemplateRoot(),
		});
		const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));

		await useRepositoryPackages(pkg, app);

		await writeFile(join(app, 'package.json'), JSON.stringify(pkg));
		installGeneratedAppDependencies(app);
		await control.unsafe(`CREATE DATABASE ${name}`);
		created = true;
		const adminUrl = new URL(adminSource),
			runtimeUrl = new URL(runtimeSource);

		adminUrl.pathname = runtimeUrl.pathname = `/${name}`;
		operations = await createOperationsRole(adminUrl.href);
		process.chdir(app);
		Object.assign(process.env, {
			DATABASE_URL: runtimeUrl.href,
			APP_DATABASE_URL: runtimeUrl.href,
			MIGRATION_DATABASE_URL: adminUrl.href,
			OPERATIONS_DATABASE_URL: operations.url,
			APP_ENV: 'local',
			FRONTEND_MODE: 'react',
			TENANCY_DRIVER: 'rls',
			TENANT_DEV_HEADERS: 'true',
			AUTH_DEV_HEADERS: 'false',
			SESSION_SECRET: 'dev-identity-secret-at-least-32-characters',
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			MAIL_DRIVER: 'log',
			REDIS_URL: '',
			SCIM_BEARER_TOKEN: '',
			SCIM_TENANT_TOKENS: '1:fixture-one,2:fixture-two',
			OIDC_ISSUER: issuer,
			OIDC_CLIENT_ID: 'fixture',
			OIDC_CLIENT_SECRET: 'fixture-secret',
			// The keyring is deployed but email encryption stays off until a test turns it on.
			KMS_ENCRYPTION_KEYRING: keyring,
		});
		delete process.env.KMS_ENCRYPTION_ACTIVE_KEY;
		admin = new SQL(postgresUrlOptions(adminUrl.href));
		let { boot: bootGenerated, migrations } = await loadGeneratedApp(app);

		await migrations.migrate({ ...process.env });
		await admin.unsafe("INSERT INTO tenant (slug) VALUES ('one'), ('two')");

		const events: SecurityEvent[] = [];

		const sink = {
			write(line: string) {
				const entry = JSON.parse(line) as Record<string, unknown>;

				if (entry.message === 'Security event') {
					events.push({
						event: String(entry.event),
						outcome: String(entry.outcome),
						mechanism: String(entry.mechanism),
					});
				}
			},
		};

		await work({
			app,
			admin,
			events,
			async encryptEmails() {
				await encryptAccountEmails(app);

				for (const file of ['src/app.ts', 'src/config/auth.ts']) {
					delete require.cache[Bun.resolveSync(`./${file}`, app)];
				}

				const reloaded = await loadGeneratedApp(app);

				bootGenerated = reloaded.boot;

				return reloaded;
			},
			async sso(origin, identity) {
				const headers = { 'x-tenant-id': '1', accept: 'application/json' };

				const begin = await fetch(`${origin}/auth/oidc`, { redirect: 'manual', headers });

				const location = new URL(begin.headers.get('location') ?? '');

				const nonce = location.searchParams.get('nonce') ?? '';

				challenges.set(nonce, {
					...identity,
					verifier: location.searchParams.get('code_challenge') ?? '',
				});
				await begin.text();
				const state = encodeURIComponent(location.searchParams.get('state') ?? '');

				return fetch(`${origin}/auth/oidc/callback?code=${nonce}&state=${state}`, {
					redirect: 'manual',
					headers: { ...headers, cookie: mergeCookies(begin) },
				});
			},
			async boot() {
				const { value: http, origin } = await bootOnFreePort(async (port, origin) => {
					process.env.OIDC_REDIRECT_URI = `${origin}/auth/oidc/callback`;

					return bootGenerated({
						migrate: false,
						mode: 'http',
						server: { port, native: { hostname: '127.0.0.1' } },
						logging: { sink },
					}) as Promise<BootstrappedApp>;
				});

				return { http, origin };
			},
		});
	} finally {
		idp.stop(true);
		process.chdir(repoRoot);
		await admin?.close();

		if (created) {
			await control.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
		}

		await operations?.drop();
		await control.close();
		await rm(root, { recursive: true, force: true });
	}
}

type ScimReply = { status: number; headers: Headers; body: Record<string, unknown> | null };

function scimClient(origin: string) {
	return async (
		method: string,
		path: string,
		options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
	): Promise<ScimReply> => {
		const response = await fetch(`${origin}/scim/v2${path}`, {
			method,
			headers: {
				authorization: `Bearer ${options.token ?? 'fixture-one'}`,
				'content-type': 'application/scim+json',
				...options.headers,
			},
			body: options.body === undefined ? undefined : JSON.stringify(options.body),
		});

		const text = await response.text();

		return {
			status: response.status,
			headers: response.headers,
			body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
		};
	};
}

function resources(reply: ScimReply): Array<Record<string, unknown>> {
	const list = reply.body?.Resources;

	if (!Array.isArray(list)) {
		throw new Error(`Expected a SCIM list, got ${reply.status}: ${JSON.stringify(reply.body)}`);
	}

	return list as Array<Record<string, unknown>>;
}

function userId(reply: ScimReply): string {
	const id = reply.body?.id;

	if (typeof id !== 'string' || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/iu.test(id)) {
		throw new Error(`Expected a SCIM user, got ${reply.status}: ${JSON.stringify(reply.body)}`);
	}

	return id;
}

const ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error';

const PATCH_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

function scimUser(attributes: Record<string, unknown>) {
	return { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], ...attributes };
}

function scimError(status: number, scimType?: string) {
	return {
		schemas: [ERROR_SCHEMA],
		...(scimType ? { scimType } : {}),
		detail: expect.any(String),
		status: String(status),
	};
}

postgresAdminTest(
	'generated SCIM filters, pages, conflicts, versions and audits users without revealing other tenants',
	async () => {
		await withIdentityApp(async ({ admin, boot, events }) => {
			const { http, origin } = await boot();

			try {
				const scim = scimClient(origin);

				const initialName = { formatted: 'Alice', givenName: 'Alice', familyName: 'Liddell' };

				const alice = await scim('POST', '/Users', {
					body: scimUser({
						userName: 'Alice@Example.test',
						externalId: 'directory-alice',
						name: initialName,
					}),
				});

				expect(alice.status).toBe(201);
				expect(alice.body?.name).toEqual(initialName);
				const aliceId = userId(alice);

				const meta = alice.body?.meta as Record<string, string>;

				const { location = '', version = '', created = '', lastModified } = meta;

				expect(new URL(location).pathname).toBe(`/scim/v2/Users/${aliceId}`);
				expect(alice.headers.get('location')).toBe(location);
				expect(alice.headers.get('etag')).toBe(version);
				expect(version).toMatch(/^"[\w-]{43}"$/);
				expect(Date.parse(created)).not.toBeNaN();
				expect(Date.parse(lastModified ?? '')).toBeGreaterThanOrEqual(Date.parse(created));
				const storedProfile = await admin.unsafe<
					{ email: string; email_lookup: string; name_type: string }[]
				>(
					`SELECT u.email, u.email_lookup, jsonb_typeof(p.name) AS name_type
							FROM auth_scim_profiles p JOIN users u ON u.id = p.user_id WHERE p.id = $1`,
					[aliceId],
				);

				expect([...storedProfile]).toEqual([
					{ email: 'alice@example.test', email_lookup: 'alice@example.test', name_type: 'object' },
				]);

				for (const userName of ['bob@example.test', 'carol@example.test']) {
					expect((await scim('POST', '/Users', { body: scimUser({ userName }) })).status).toBe(201);
				}

				// One answer whether the address is taken here or in another tenant.
				const here = await scim('POST', '/Users', {
					body: scimUser({ userName: 'alice@example.test' }),
				});

				const elsewhere = await scim('POST', '/Users', {
					token: 'fixture-two',
					body: scimUser({ userName: 'alice@example.test' }),
				});

				expect(here.status).toBe(409);
				expect(here.body).toEqual(scimError(409, 'uniqueness'));
				expect(elsewhere).toMatchObject({ status: here.status, body: here.body });
				const dave = await scim('POST', '/Users', {
					token: 'fixture-two',
					body: scimUser({ userName: 'dave@example.test' }),
				});

				const conflictingUpdate = await scim('PUT', `/Users/${userId(dave)}`, {
					token: 'fixture-two',
					body: scimUser({
						userName: 'alice@example.test',
						emails: [{ value: 'alice@example.test', primary: true }],
						name: { formatted: 'Dave' },
					}),
				});

				expect(conflictingUpdate).toMatchObject({ status: here.status, body: here.body });
				expect(
					(await scim('POST', '/Users', { body: scimUser({ userName: 'not-an-address' }) })).body,
				).toEqual(scimError(400, 'invalidValue'));

				// Filters: unsupported expressions are errors, never a full listing.
				for (const filter of [
					'displayName eq "Alice"',
					'userName eq "alice@example.test" or userName pr',
					'userName co "alice"',
					'userName eq alice@example.test',
				]) {
					const reply = await scim('GET', `/Users?filter=${encodeURIComponent(filter)}`);

					expect({ filter, status: reply.status, body: reply.body }).toEqual({
						filter,
						status: 400,
						body: scimError(400, 'invalidFilter'),
					});
				}

				const byFilter = async (filter: string, token?: string) =>
					resources(await scim('GET', `/Users?filter=${encodeURIComponent(filter)}`, { token }));

				for (const filter of [
					'emails.value eq "ALICE@example.test"',
					'userName eq "alice@example.test"',
					'externalId eq "directory-alice"',
					`id eq "${aliceId}"`,
				]) {
					const found = await byFilter(filter);

					expect(found.map((user) => user.id)).toEqual([aliceId]);
					expect(found[0]?.name).toEqual(initialName);
				}

				expect(await byFilter('id eq "not-a-resource-id"')).toEqual([]);
				expect(await byFilter('userName eq "alice@example.test"', 'fixture-two')).toEqual([]);

				// Paging: integers only, totals for count=0, stable id order.
				const counted = await scim('GET', '/Users?count=0');

				expect(counted.body).toMatchObject({ totalResults: 3, itemsPerPage: 0, Resources: [] });
				for (const query of ['startIndex=abc', 'count=2.5', 'count=', 'startIndex=1e3']) {
					expect((await scim('GET', `/Users?${query}`)).body).toEqual(
						scimError(400, 'invalidValue'),
					);
				}

				expect((await scim('GET', '/Users?startIndex=99999999999')).body).toMatchObject({
					totalResults: 3,
					startIndex: 99999999999,
					Resources: [],
				});
				expect((await scim('GET', '/Users?count=-5')).body).toMatchObject({ itemsPerPage: 0 });
				const all = resources(await scim('GET', '/Users')).map((user) => user.id);

				expect(all).toHaveLength(3);
				expect(all).toEqual([...all].sort());
				expect(
					resources(await scim('GET', '/Users?startIndex=2&count=1')).map((user) => user.id),
				).toEqual(all.slice(1, 2));

				// Versions: a stale If-Match changes nothing.
				const current = await scim('GET', `/Users/${aliceId}`);

				expect(current.status).toBe(200);
				expect(current.body?.name).toEqual(initialName);

				const etag = current.headers.get('etag') ?? '';

				const stale = await scim('PUT', `/Users/${aliceId}`, {
					headers: { 'if-match': '"stale"' },
					body: scimUser({ userName: 'alice@example.test', name: { formatted: 'Other' } }),
				});

				expect(stale.status).toBe(412);
				const replacementName = { ...initialName, formatted: 'Alice Liddell' };

				const renamed = await scim('PUT', `/Users/${aliceId}`, {
					headers: { 'if-match': etag },
					body: scimUser({ userName: 'alice@example.test', name: replacementName }),
				});

				expect(renamed.status).toBe(200);
				expect(renamed.body?.name).toEqual(replacementName);
				expect(renamed.headers.get('etag')).not.toBe(etag);

				// A new address is unproven: verification goes and every credential is fenced.
				await admin.unsafe(
					'UPDATE users SET email_verified_at = NOW() WHERE id = (SELECT user_id FROM auth_scim_profiles WHERE id = $1)',
					[aliceId],
				);
				const state = async () => [
					...(await admin.unsafe<{ verified: boolean; auth_version: number }[]>(
						`SELECT u.email_verified_at IS NOT NULL AS verified, u.auth_version
							FROM auth_scim_profiles p JOIN users u ON u.id = p.user_id WHERE p.id = $1`,
						[aliceId],
					)),
				];

				const [before] = await state();

				const epoch = Number(before?.auth_version);

				const patch = (Operations: unknown[]) =>
					scim('PATCH', `/Users/${aliceId}`, { body: { schemas: [PATCH_SCHEMA], Operations } });

				const updatedName = await patch([
					{ op: 'replace', path: 'name.formatted', value: 'Alice L.' },
				]);

				expect(updatedName.status).toBe(200);
				expect(updatedName.body?.name).toEqual({ ...replacementName, formatted: 'Alice L.' });
				expect(await state()).toEqual([{ verified: true, auth_version: epoch }]);
				const moved = await patch([
					{ op: 'replace', path: 'emails.value', value: 'alice.new@example.test' },
				]);

				expect(moved.status).toBe(200);
				expect(moved.body?.userName).toBe('alice@example.test');
				expect(moved.body?.emails).toEqual([{ value: 'alice.new@example.test', primary: true }]);
				expect(await state()).toEqual([{ verified: false, auth_version: epoch + 1 }]);
				expect(await patch([{ op: 'replace', path: 'active', value: false }])).toMatchObject({
					status: 200,
				});
				expect(await patch([{ op: 'replace', path: 'active', value: true }])).toMatchObject({
					status: 200,
				});

				// Deletion: a missing user is 404; a deleted one is gone.
				expect((await scim('DELETE', '/Users/999999')).body).toEqual(scimError(404));
				const bob = (await byFilter('userName eq "bob@example.test"'))[0]?.id;

				expect((await scim('DELETE', `/Users/${bob}`)).status).toBe(204);
				expect((await scim('GET', `/Users/${bob}`)).status).toBe(404);
				expect((await scim('GET', '/Users', { token: 'unissued' })).status).toBe(401);

				const scimEvents = events.filter((event) => event.mechanism === 'scim');

				expect(scimEvents).toEqual([
					...['alice', 'bob', 'carol', 'dave'].map(() => ({
						event: 'auth.provisioning',
						outcome: 'success',
						mechanism: 'scim',
					})),
					{ event: 'auth.account-email-change', outcome: 'success', mechanism: 'scim' },
					{ event: 'auth.account-suspension', outcome: 'success', mechanism: 'scim' },
					{ event: 'auth.account-reactivation', outcome: 'success', mechanism: 'scim' },
					{ event: 'auth.account-deletion', outcome: 'success', mechanism: 'scim' },
					{ event: 'auth.provisioning', outcome: 'denied', mechanism: 'scim' },
				]);
			} finally {
				await http.context.dispose();
			}
		});
	},
	120_000,
);

postgresAdminTest(
	'generated OIDC binds accounts by subject and preserves sign-in after email encryption',
	async () => {
		await withIdentityApp(async ({ admin, boot, events, sso, encryptEmails }) => {
			let { http, origin } = await boot();

			const password = 'Fixture!Password123';

			const localEmail = 'local@example.test';

			const provider = { subject: 'directory-employee', email: 'Fresh@Example.test' };

			const tenant = { 'x-tenant-id': '1' };

			async function post(path: string, body: object) {
				const csrf = await jsonCsrfHeaders(origin);

				return fetch(`${origin}${path}`, {
					method: 'POST',
					redirect: 'manual',
					headers: {
						...csrf.headers,
						...tenant,
						cookie: csrf.cookie,
						'content-type': 'application/json',
						accept: 'application/json',
					},
					body: JSON.stringify(body),
				});
			}

			async function token(email: string, secret: string): Promise<string | null> {
				const response = await post('/api/v1/auth/tokens', { email, password: secret });

				const body = (await response.json()) as { token?: string };

				return response.status === 200 && body.token ? body.token : null;
			}

			async function signedIn(headers: Record<string, string>): Promise<number> {
				const response = await fetch(`${origin}/api/user`, { headers: { ...tenant, ...headers } });

				await response.text();

				return response.status;
			}

			async function expectSsoAccount(response: Response, expected: { id: number; email: string }) {
				expect(response.status).toBe(302);
				expect(response.headers.get('location')).toBe('/');
				await response.text();
				const session = await fetch(`${origin}/api/v1/auth/me`, {
					headers: { ...tenant, cookie: mergeCookies(response) },
				});

				expect(session.status).toBe(200);
				expect(await session.json()).toMatchObject(expected);
			}

			type Account = { id: number; verified: boolean; auth_version: number };

			// Until encryption is turned on, the lookup column holds the address itself.
			let sealed = false;

			const account = async (email: string): Promise<Account[]> => [
				...(await admin.unsafe<Account[]>(
					`SELECT id, email_verified_at IS NOT NULL AS verified, auth_version
						FROM users WHERE email_lookup = $1`,
					[
						sealed
							? emailCipher(process.env).emailLookupForQuery(email)
							: email.trim().toLowerCase(),
					],
				)),
			];

			try {
				expect(
					(
						await post('/api/v1/auth/register', {
							name: 'Local account',
							email: localEmail,
							password,
						})
					).status,
				).toBe(201);
				const localToken = await token(localEmail, password);

				expect(localToken).not.toBeNull();
				expect(await signedIn({ authorization: `Bearer ${localToken}` })).toBe(200);
				const [before] = await account(localEmail);

				if (!before) {
					throw new Error('Registration did not create an account.');
				}

				expect(before.verified).toBe(false);

				const collision = await sso(origin, {
					subject: 'unlinked-directory-user',
					email: localEmail,
				});

				expect(collision.status).toBe(403);
				expect(await collision.json()).toEqual({
					error: 'OIDC user is not provisioned.',
					code: 'forbidden',
				});
				expect(await signedIn({ cookie: mergeCookies(collision) })).toBe(401);
				expect(await account(localEmail)).toEqual([before]);
				expect(await signedIn({ authorization: `Bearer ${localToken}` })).toBe(200);
				expect(await token(localEmail, password)).not.toBeNull();

				const first = await sso(origin, provider);

				expect(first.status).toBe(302);
				const freshEmail = 'fresh@example.test';

				const [provisioned] = await account(freshEmail);

				if (!provisioned) {
					throw new Error('OIDC did not provision an account.');
				}

				expect(provisioned.verified).toBe(true);
				const expectedUser = { id: provisioned.id, email: freshEmail };

				await expectSsoAccount(first, expectedUser);

				await expectSsoAccount(await sso(origin, { ...provider, email: localEmail }), expectedUser);
				expect(await account(localEmail)).toEqual([before]);
				expect(await account(freshEmail)).toEqual([provisioned]);
				const otherSubject = await sso(origin, { ...provider, subject: 'other-directory-user' });

				expect(otherSubject.status).toBe(403);
				expect(await otherSubject.json()).toEqual({
					error: 'OIDC user is not provisioned.',
					code: 'forbidden',
				});
				expect(await signedIn({ cookie: mergeCookies(otherSubject) })).toBe(401);
				const bindings = await admin.unsafe<{ workspace_id: number; user_id: number }[]>(
					'SELECT workspace_id, user_id FROM auth_external_identities',
				);

				expect([...bindings]).toEqual([{ workspace_id: 1, user_id: provisioned.id }]);
				expect(events.filter((event) => event.mechanism === 'oidc')).toEqual([
					{ event: 'auth.login', outcome: 'denied', mechanism: 'oidc' },
					{ event: 'auth.login', outcome: 'success', mechanism: 'oidc' },
					{ event: 'auth.login', outcome: 'success', mechanism: 'oidc' },
					{ event: 'auth.login', outcome: 'denied', mechanism: 'oidc' },
				]);

				const directoryEmail = 'scim@example.test';

				const directoryAccount = await scimClient(origin)('POST', '/Users', {
					body: scimUser({ userName: directoryEmail }),
				});

				expect(directoryAccount.status).toBe(201);
				const directoryId = userId(directoryAccount);

				// Turn email encryption on: the rotation command encrypts existing rows in place.
				await http.context.dispose();
				const { rotateEncryption } = await encryptEmails();

				sealed = true;

				expect(await rotateEncryption({ ...process.env })).toBeGreaterThan(0);
				const rows = await admin.unsafe<{ email: string; email_lookup: string }[]>(
					'SELECT email, email_lookup FROM users ORDER BY id',
				);

				expect(rows).toHaveLength(3);
				for (const row of rows) {
					expect(row.email.startsWith('enc:v2:')).toBe(true);
					expect(row.email_lookup).toMatch(/^[0-9a-f]{64}$/);
				}

				// A second run finds nothing left to rewrite.
				expect(await rotateEncryption({ ...process.env })).toBe(0);
				expect(
					await admin.unsafe<{ email: string; email_lookup: string }[]>(
						'SELECT email, email_lookup FROM users ORDER BY id',
					),
				).toEqual(rows);
				({ http, origin } = await boot());
				await expectSsoAccount(await sso(origin, provider), expectedUser);
				const scim = scimClient(origin);

				const found = resources(
					await scim(
						'GET',
						`/Users?filter=${encodeURIComponent('emails.value eq "SCIM@example.test"')}`,
					),
				);

				expect(found).toMatchObject([{ id: directoryId, userName: directoryEmail }]);
				expect(
					(await scim('POST', '/Users', { body: scimUser({ userName: 'new@example.test' }) }))
						.status,
				).toBe(201);
				expect(
					(
						await post('/api/v1/auth/register', {
							name: 'Newcomer',
							email: 'joined@example.test',
							password,
						})
					).status,
				).toBe(201);
				expect(await token('joined@example.test', password)).not.toBeNull();
				const stored = await admin.unsafe<{ email: string }[]>(
					"SELECT email FROM users WHERE email NOT LIKE 'enc:v2:%'",
				);

				expect([...stored]).toEqual([]);
				expect(await account('new@example.test')).toHaveLength(1);
			} finally {
				await http.context.dispose();
			}
		});
	},
	180_000,
);
