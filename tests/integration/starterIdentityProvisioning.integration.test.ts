import { afterEach, expect } from 'bun:test';
import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BootstrappedApp } from '@getstrata/bootstrap/application';
import { oidcAccessTokenHash } from '@getstrata/core/auth/oauth/oidcIdToken';
import { createFieldEncryptionCodec } from '@getstrata/core/crypto/fieldEncryption';
import { SQL } from 'bun';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../packages/strata-starter/src/generate.ts';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { bootOnFreePort } from '../helpers/freePort.ts';
import { postgresAdminTest } from '../helpers/infrastructure';
import { jsonCsrfHeaders, mergeCookies } from '../helpers/jsonCsrf';
import { createOperationsRole } from '../helpers/operationsRole';
import { fixtureLayers, parseFixtureArgs } from '../helpers/starterFixture.ts';
import { installGeneratedAppDependencies, repoRoot } from '../unit/cli/helpers';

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
	sso(origin: string, email: string): Promise<Response>;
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

	const challenges = new Map<string, string>();

	let idpEmail = '';

	let issuer = '';

	const idp: ReturnType<typeof Bun.serve> = Bun.serve({
		port: 0,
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

			if (url.pathname !== '/token' || challenges.get(code) !== verifier) {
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
					sub: `subject-${idpEmail}`,
					email: idpEmail,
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
					'--auth=cookie-token-jwt',
					'--mfa',
					'--email-verification',
					'--yes',
				]),
			),
			templateRoot: resolveTemplateRoot(),
		});
		const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));

		for (const part of ['core', 'bootstrap', 'cli']) {
			pkg.dependencies[`@getstrata/${part}`] = `file:${join(repoRoot, `packages/strata-${part}`)}`;
		}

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
			JWT_SECRET: 'fixture-identity-jwt-secret-at-least-32-characters',
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			MAIL_DRIVER: 'log',
			REDIS_URL: '',
			FEATURE_SCIM: 'true',
			SCIM_BEARER_TOKEN: '',
			SCIM_TENANT_TOKENS: '1:fixture-one,2:fixture-two',
			FEATURE_REGISTRATION: 'true',
			FEATURE_EMAIL_VERIFICATION: 'false',
			FEATURE_MFA: 'true',
			FEATURE_API_TOKENS: 'true',
			FEATURE_OAUTH: 'true',
			OIDC_ISSUER: issuer,
			OIDC_CLIENT_ID: 'fixture',
			OIDC_CLIENT_SECRET: 'fixture-secret',
			// The keyring is deployed but email encryption stays off until a test turns it on.
			KMS_ENCRYPTION_KEYRING: keyring,
			FEATURE_FIELD_ENCRYPTION: 'false',
		});
		delete process.env.KMS_ENCRYPTION_KEY;
		delete process.env.KMS_ENCRYPTION_ACTIVE_KEY;
		admin = new SQL(postgresUrlOptions(adminUrl.href));
		const { migrate } = await import(join(app, 'src/db/migrate.ts'));

		await migrate();
		await admin.unsafe("INSERT INTO tenant (slug) VALUES ('one'), ('two')");
		const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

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
			async sso(origin, email) {
				idpEmail = email;
				const headers = { 'x-tenant-id': '1' };

				const begin = await fetch(`${origin}/auth/oidc`, { redirect: 'manual', headers });

				const location = new URL(begin.headers.get('location') ?? '');

				const nonce = location.searchParams.get('nonce') ?? '';

				challenges.set(nonce, location.searchParams.get('code_challenge') ?? '');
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

					return bootstrapApp({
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

function userId(reply: ScimReply): number {
	const id = Number(reply.body?.id);

	if (!Number.isSafeInteger(id)) {
		throw new Error(`Expected a SCIM user, got ${reply.status}: ${JSON.stringify(reply.body)}`);
	}

	return id;
}

const ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error';

const PATCH_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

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

				const alice = await scim('POST', '/Users', {
					body: { userName: 'Alice@Example.test', name: { formatted: 'Alice' } },
				});

				expect(alice.status).toBe(201);
				const aliceId = userId(alice);

				const meta = alice.body?.meta as Record<string, string>;

				const { location = '', version = '', created = '', lastModified } = meta;

				expect(new URL(location).pathname).toBe(`/scim/v2/Users/${aliceId}`);
				expect(alice.headers.get('location')).toBe(location);
				expect(alice.headers.get('etag')).toBe(version);
				expect(version).toMatch(/^W\/"[\w-]{22}"$/);
				expect(Date.parse(created)).not.toBeNaN();
				expect(lastModified).toBe(created);
				// Encryption is off: the address and its lookup are the normalized plaintext.
				expect(
					await admin.unsafe('SELECT email, email_lookup FROM users WHERE id = $1', [aliceId]),
				).toEqual([{ email: 'alice@example.test', email_lookup: 'alice@example.test' }]);

				for (const userName of ['bob@example.test', 'carol@example.test']) {
					expect((await scim('POST', '/Users', { body: { userName } })).status).toBe(201);
				}

				// One answer whether the address is taken here or in another tenant.
				const here = await scim('POST', '/Users', { body: { userName: 'alice@example.test' } });

				const elsewhere = await scim('POST', '/Users', {
					token: 'fixture-two',
					body: { userName: 'alice@example.test' },
				});

				expect(here.status).toBe(409);
				expect(here.body).toEqual(scimError(409, 'uniqueness'));
				expect(elsewhere).toMatchObject({ status: here.status, body: here.body });
				const dave = await scim('POST', '/Users', {
					token: 'fixture-two',
					body: { userName: 'dave@example.test' },
				});

				const takeover = await scim('PUT', `/Users/${userId(dave)}`, {
					token: 'fixture-two',
					body: { userName: 'alice@example.test', name: { formatted: 'Dave' } },
				});

				expect(takeover).toMatchObject({ status: here.status, body: here.body });
				expect(
					(await scim('POST', '/Users', { body: { userName: 'not-an-address' } })).body,
				).toEqual(scimError(400, 'invalidValue'));

				// Filters: unsupported expressions are errors, never a full listing.
				for (const filter of [
					'externalId eq "alice"',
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
					resources(
						await scim('GET', `/Users?filter=${encodeURIComponent(filter)}`, { token }),
					).map((user) => Number(user.id));

				expect(await byFilter('emails.value eq "ALICE@example.test"')).toEqual([aliceId]);
				expect(await byFilter('userName eq "alice@example.test"')).toEqual([aliceId]);
				expect(await byFilter(`id eq "${aliceId}"`)).toEqual([aliceId]);
				expect(await byFilter('id eq "not-a-number"')).toEqual([]);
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
				const all = resources(await scim('GET', '/Users')).map((user) => Number(user.id));

				expect(all).toEqual([...all].sort((a, b) => a - b));
				expect(
					resources(await scim('GET', '/Users?startIndex=2&count=1')).map((u) => Number(u.id)),
				).toEqual(all.slice(1, 2));

				// Versions: a stale If-Match changes nothing.
				const current = await scim('GET', `/Users/${aliceId}`);

				const etag = current.headers.get('etag') ?? '';

				const stale = await scim('PUT', `/Users/${aliceId}`, {
					headers: { 'if-match': 'W/"stale"' },
					body: { userName: 'alice@example.test', name: { formatted: 'Mallory' } },
				});

				expect(stale.status).toBe(412);
				const renamed = await scim('PUT', `/Users/${aliceId}`, {
					headers: { 'if-match': etag },
					body: { userName: 'alice@example.test', name: { formatted: 'Alice Liddell' } },
				});

				expect(renamed.status).toBe(200);
				expect(renamed.headers.get('etag')).not.toBe(etag);

				// A new address is unproven: verification goes and every credential is fenced.
				await admin.unsafe('UPDATE users SET email_verified_at = NOW() WHERE id = $1', [aliceId]);
				const state = async () => [
					...(await admin.unsafe<{ verified: boolean; auth_version: number }[]>(
						'SELECT email_verified_at IS NOT NULL AS verified, auth_version FROM users WHERE id = $1',
						[aliceId],
					)),
				];

				const [before] = await state();

				const epoch = Number(before?.auth_version);

				const patch = (Operations: unknown[]) =>
					scim('PATCH', `/Users/${aliceId}`, { body: { schemas: [PATCH_SCHEMA], Operations } });

				expect(
					(await patch([{ op: 'replace', path: 'name.formatted', value: 'Alice L.' }])).status,
				).toBe(200);
				expect(await state()).toEqual([{ verified: true, auth_version: epoch }]);
				const moved = await patch([
					{ op: 'replace', path: 'userName', value: 'alice.new@example.test' },
				]);

				expect(moved.status).toBe(200);
				expect(moved.body?.userName).toBe('alice.new@example.test');
				expect(await state()).toEqual([{ verified: false, auth_version: epoch + 1 }]);
				expect(await patch([{ op: 'replace', path: 'active', value: false }])).toMatchObject({
					status: 200,
				});
				expect(await patch([{ op: 'replace', path: 'active', value: true }])).toMatchObject({
					status: 200,
				});

				// Deletion: a missing user is 404; a deleted one is gone.
				expect((await scim('DELETE', '/Users/999999')).body).toEqual(scimError(404));
				const bob = (await byFilter('userName eq "bob@example.test"'))[0];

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
	'generated SSO takes over an unverified account, and emails encrypt in place and keep signing in',
	async () => {
		await withIdentityApp(async ({ app, admin, boot, events, sso }) => {
			let { http, origin } = await boot();

			const password = 'Attacker!Password123';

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

			type Account = { id: number; verified: boolean; auth_version: number };

			const account = async (email: string): Promise<Account[]> => [
				...(await admin.unsafe<Account[]>(
					`SELECT id, email_verified_at IS NOT NULL AS verified, auth_version
						FROM users WHERE email_lookup = $1`,
					[createFieldEncryptionCodec(process.env).emailLookupForQuery(email)],
				)),
			];

			try {
				// Someone who does not own the address registers it first and keeps a credential.
				expect(
					(
						await post('/api/v1/auth/register', {
							name: 'Squatter',
							email: 'victim@example.test',
							password,
						})
					).status,
				).toBe(201);
				const squatted = await token('victim@example.test', password);

				expect(squatted).not.toBeNull();
				expect(await signedIn({ authorization: `Bearer ${squatted}` })).toBe(200);
				const [before] = await account('victim@example.test');

				expect(before).toMatchObject({ verified: false });

				// The address's owner signs in through the IdP, which verified it.
				const claimed = await sso(origin, 'Victim@Example.test');

				expect(claimed.status).toBe(302);
				expect(claimed.headers.get('location')).toBe('/');
				expect(await signedIn({ cookie: mergeCookies(claimed) })).toBe(200);
				expect(await account('victim@example.test')).toEqual([
					{
						id: Number(before?.id),
						verified: true,
						auth_version: Number(before?.auth_version) + 1,
					},
				]);
				// Nothing the first party held still works.
				expect(await signedIn({ authorization: `Bearer ${squatted}` })).toBe(401);
				expect(await token('victim@example.test', password)).toBeNull();

				// A verified account signs in without another takeover.
				expect((await sso(origin, 'victim@example.test')).status).toBe(302);
				expect((await account('victim@example.test'))[0]?.auth_version).toBe(
					Number(before?.auth_version) + 1,
				);
				// A just-in-time account carries the IdP's verification.
				expect((await sso(origin, 'fresh@example.test')).status).toBe(302);
				expect(await account('fresh@example.test')).toMatchObject([{ verified: true }]);
				expect(events.filter((event) => event.event === 'auth.account-claim')).toEqual([
					{ event: 'auth.account-claim', outcome: 'success', mechanism: 'oidc' },
				]);

				// Turn email encryption on: the rotation command encrypts existing rows in place.
				await http.context.dispose();
				process.env.FEATURE_FIELD_ENCRYPTION = 'true';
				const { encryptionRotationCommand } = await import(
					join(app, 'src/cli/encryptionRotation.ts')
				);

				await encryptionRotationCommand();
				const rows = await admin.unsafe<{ email: string; email_lookup: string }[]>(
					'SELECT email, email_lookup FROM users ORDER BY id',
				);

				expect(rows).toHaveLength(2);
				for (const row of rows) {
					expect(row.email.startsWith('enc:v2:')).toBe(true);
					expect(row.email_lookup).toMatch(/^[0-9a-f]{64}$/);
				}

				// A second run finds nothing left to rewrite.
				await encryptionRotationCommand();
				expect(
					await admin.unsafe<{ email: string; email_lookup: string }[]>(
						'SELECT email, email_lookup FROM users ORDER BY id',
					),
				).toEqual(rows);
				({ http, origin } = await boot());
				const returning = await sso(origin, 'victim@example.test');

				expect(returning.status).toBe(302);
				expect(await signedIn({ cookie: mergeCookies(returning) })).toBe(200);
				const scim = scimClient(origin);

				const found = resources(
					await scim(
						'GET',
						`/Users?filter=${encodeURIComponent('emails.value eq "VICTIM@example.test"')}`,
					),
				);

				expect(found.map((user) => user.userName)).toEqual(['victim@example.test']);
				expect(
					(await scim('POST', '/Users', { body: { userName: 'new@example.test' } })).status,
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
