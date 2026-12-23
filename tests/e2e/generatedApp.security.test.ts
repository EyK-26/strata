import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { get as httpGet } from 'node:http';

import type { BootstrappedApp } from '@getstrata/bootstrap/application';
import { enterpriseIdentityBinding } from '@getstrata/bootstrap/auth/accounts';
import { hashOneTimeToken } from '@getstrata/core/auth/oneTimeToken';
import { sessionBrowserCookieName } from '@getstrata/core/auth/sessionCookie';
import { resolveTokenPepper } from '@getstrata/core/auth/tokenHash';
import type { Application } from '@getstrata/core/contracts/application';
import type { ServiceToken } from '@getstrata/core/contracts/token';
import { createMfaSecretCodec, protectMfaSecret } from '@getstrata/core/crypto/mfaSecret';
import type { MailMessage, MailSender } from '@getstrata/core/mail/mailer';
import { generateTotp, generateTotpSecret } from '@getstrata/core/security/totp';
import type { LivePostgresRole } from '@getstrata/core/tenant/enableTenantRls';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { grantPostgresAppRolePrivileges } from '../../src/core/tenant/postgresAppRole';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { createGeneratedSecurityApp } from '../helpers/generatedSecurityApp';
import { generatedRuntimeGrants } from '../helpers/generatedStarterMigrations';
import { waitForHealthStatus } from '../helpers/healthProbeExpiry';
import { jsonCsrfHeaders } from '../helpers/jsonCsrf';
import { createSignedSamlResponse, samlFixtureRequestId } from '../helpers/samlFixture';

let fixture: Awaited<ReturnType<typeof createGeneratedSecurityApp>>;

let appRoot: string;

function cookieHeader(response: Response, previous = ''): string {
	const jar = new Map<string, string>();

	for (const part of previous
		.split(';')
		.map((item) => item.trim())
		.filter(Boolean)) {
		const [name, ...rest] = part.split('=');

		if (name) {
			jar.set(name, rest.join('='));
		}
	}

	for (const header of response.headers.getSetCookie()) {
		const pair = header.split(';')[0] ?? '';

		const [name, ...rest] = pair.split('=');

		if (name) {
			if (/;\s*max-age=0(?:;|$)/i.test(header)) {
				jar.delete(name);
			} else {
				jar.set(name, rest.join('='));
			}
		}
	}

	return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

const previousEnv = { ...process.env };

let origin = '';

/** A hidden input of a generated form, or the setup key shown for manual entry. */
function formValue(html: string, field: '_token' | 'secret' | 'setupToken'): string {
	const pattern =
		field === 'secret' ? 'Setup key: <code>([^<]+)</code>' : `name="${field}" value="([^"]+)"`;

	const value = new RegExp(pattern).exec(html)?.[1];

	if (!value) {
		throw new Error(`Missing ${field} in the generated form`);
	}

	return value.replaceAll('&amp;', '&');
}

async function getBrowserForm(path: string, cookies = '') {
	const response = await fetch(new URL(path, origin), {
		headers: { cookie: cookies },
		redirect: 'manual',
	});

	expect(response.status).toBe(200);
	const html = await response.text();

	return { html, csrf: formValue(html, '_token'), cookies: cookieHeader(response, cookies) };
}

function postBrowserForm(
	path: string,
	cookies: string,
	csrf: string,
	fields: Record<string, string>,
) {
	return fetch(new URL(path, origin), {
		method: 'POST',
		headers: { cookie: cookies, origin, 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({ ...fields, _token: csrf }),
		redirect: 'manual',
	});
}

let inspectHealth: (() => Promise<unknown>) | undefined;

let verifyAddressOwnership: (() => Promise<void>) | undefined;

type SecurityApp = BootstrappedApp & {
	server: import('bun').Server<unknown>;
};

let mainApp: SecurityApp;

let fixtureUncertain = false;

const owners = new Set<Application>();

let sql: Bun.SQL;

const commandEnvelope = {
	kind: 'command',
	actor: { kind: 'system', policy: 'fixture.generated-security' },
} as const;

async function runtimeQuery<Row>(
	text: string,
	params: readonly unknown[] = [],
): Promise<readonly Row[]> {
	return mainApp.invoke(commandEnvelope, ({ database }) => database.execute<Row>({ text, params }));
}

async function startOwned(
	overrides: Record<string, string | undefined> = {},
	port = 0,
): Promise<SecurityApp> {
	const previous = { ...process.env };

	try {
		for (const [key, value] of Object.entries(overrides)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}

		const { createAppServer } = await import(`${appRoot}/src/bootstrap/createApp.ts`);

		const app = await createAppServer({
			migrate: false,
			server: { port, native: { hostname: '127.0.0.1' } },
			onConstructed: (owner: Application) => {
				owners.add(owner);
			},
		});

		expect(app.server).toBeDefined();

		return app;
	} finally {
		for (const key of Object.keys(process.env)) {
			if (!(key in previous)) {
				delete process.env[key];
			}
		}

		Object.assign(process.env, previous);
	}
}

async function stopOwner(owner: Application) {
	const result = await owner.stop();

	expect(result.successful).toBe(true);
	owners.delete(owner);
}

async function withOwner(
	overrides: Record<string, string | undefined>,
	work: (app: SecurityApp) => Promise<void>,
	port = 0,
) {
	const failures: unknown[] = [];

	const initialOwners = new Set(owners);

	try {
		const app = await startOwned(overrides, port);

		await work(app);
	} catch (error) {
		failures.push(error);
	}
	for (const owner of [...owners]) {
		if (!initialOwners.has(owner)) {
			try {
				await stopOwner(owner);
			} catch (error) {
				failures.push(error);
			}
		}
	}

	if (failures.length === 1) {
		throw failures[0];
	}

	if (failures.length > 1) {
		throw new AggregateError(failures, 'Configured security app and cleanup failed');
	}
}

async function reserveAddress() {
	const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });

	const result = { port: reservation.port, origin: reservation.url.origin };

	await reservation.stop(true);

	return result;
}

function idpShapedHeaders(): Record<string, string> {
	return {
		'content-type': 'application/x-www-form-urlencoded',
		origin: 'https://idp.example.test',
		referer: 'https://idp.example.test/sso',
		'sec-fetch-site': 'cross-site',
	};
}

beforeAll(async () => {
	fixture = await createGeneratedSecurityApp();
	// The app resolves paths from its own root. Changing cwd splits Bun’s JUnit file identity.
	appRoot = fixture.app;
	process.env.DATABASE_URL = process.env.APP_DATABASE_URL = fixture.runtimeUrl;
	process.env.MIGRATION_DATABASE_URL = fixture.migrationUrl;
	process.env.OPERATIONS_DATABASE_URL = fixture.operationsUrl ?? '';
	process.env.APP_ENV = 'local';
	process.env.APP_DEBUG = 'false';
	process.env.FRONTEND_MODE = 'react';
	process.env.TENANCY_DRIVER = 'rls';
	process.env.AUTH_DEV_HEADERS = 'false';
	process.env.SESSION_SECRET =
		process.env.SESSION_SECRET || 'dev-session-secret-change-me-please-32ch';
	process.env.TOKEN_HASH_PEPPER = process.env.TOKEN_HASH_PEPPER || 'dev-token-pepper-change-me';
	process.env.FEATURE_API_TOKENS = 'true';
	process.env.FEATURE_SCIM = 'true';
	process.env.SCIM_BEARER_TOKEN = 'strata-scim-tenant-1-production-length-token';
	process.env.SCIM_TENANT_TOKENS =
		'1:strata-scim-tenant-1-production-length-token,2:strata-scim-tenant-2-production-length-token';
	process.env.FEATURE_REGISTRATION = 'true';
	process.env.FEATURE_SAML = 'false';
	process.env.FEATURE_MFA = 'true';
	// As in the generated .env: MFA secrets encrypt, account emails stay plaintext.
	process.env.FEATURE_FIELD_ENCRYPTION = 'false';
	process.env.KMS_ENCRYPTION_KEYRING = encryptionKeyring(
		'0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
	);
	process.env.FEATURE_PUBLIC_READS = 'false';
	process.env.MAIL_DRIVER = 'log';
	process.env.APP_ENV_METRICS = 'local';
	process.env.METRICS_TOKEN = '';

	const { migrations } = await import(`${appRoot}/src/bootstrap/createApp.ts`);

	await migrations.migrate({ ...process.env });
	await (await import(`${appRoot}/src/db/seed.ts`)).seed();
	const migrationUrl = process.env.MIGRATION_DATABASE_URL?.trim();

	if (!migrationUrl) {
		throw new Error('MIGRATION_DATABASE_URL is required for fixture setup');
	}

	sql = new Bun.SQL(postgresUrlOptions(migrationUrl));
	mainApp = await startOwned();
	const server = mainApp.server;

	expect(server.hostname).toBe('127.0.0.1');
	origin = server.url.origin;
	verifyAddressOwnership = async () => {
		const other = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: () => new Response('other-service', { status: 401 }),
		});

		const failures: unknown[] = [];

		const initialOwners = new Set(owners);

		try {
			let rejected = false;

			try {
				await startOwned({}, other.port);
			} catch (error) {
				rejected = true;
				const seen = new Set<unknown>();

				const occupied = (value: unknown): boolean => {
					if (!value || typeof value !== 'object' || seen.has(value)) {
						return false;
					}

					seen.add(value);
					const row = value as {
						code?: unknown;
						message?: unknown;
						cause?: unknown;
						errors?: readonly unknown[];
					};

					return (
						row.code === 'EADDRINUSE' ||
						/EADDRINUSE|address already in use|port.*in use/i.test(String(row.message ?? '')) ||
						occupied(row.cause) ||
						(Array.isArray(row.errors) && row.errors.some(occupied))
					);
				};

				expect(occupied(error)).toBe(true);
			}
			expect(rejected).toBe(true);
			await withOwner({}, async (owned) => {
				expect(owned.server.hostname).toBe('127.0.0.1');
				expect(owned.server.port).not.toBe(other.port);
				const health = await fetch(new URL('/health', owned.server.url), { redirect: 'manual' });

				expect(health.status).toBe(200);
				expect(await health.text()).toBe('ok');
				const unrelated = await fetch(other.url);

				expect(unrelated.status).toBe(401);
				expect(await unrelated.text()).toBe('other-service');
			});
		} catch (error) {
			failures.push(error);
		}
		for (const owner of [...owners]) {
			if (!initialOwners.has(owner)) {
				try {
					await stopOwner(owner);
				} catch (error) {
					failures.push(error);
				}
			}
		}

		try {
			await other.stop(true);
		} catch (error) {
			failures.push(error);
		}

		if (failures.length === 1) {
			throw failures[0];
		}

		if (failures.length > 1) {
			throw new AggregateError(failures, 'Binding control and cleanup failed');
		}
	};
	inspectHealth = async () => {
		const wire = await new Promise((resolve) => {
			const request = httpGet(
				`${origin}/health`,
				{ signal: AbortSignal.timeout(2000) },
				(response) => {
					let body = '';

					response.on('data', (chunk) => {
						body = (body + chunk.toString()).slice(0, 1024);
					});
					response.on('end', () => resolve({ status: response.statusCode, body }));
				},
			);

			request.on('error', (error) => resolve({ error: error.message }));
		});

		return { origin, serverUrl: server.url.href, wire };
	};
}, 150000);

afterAll(async () => {
	const failures: unknown[] = [];

	let ownersClosed = !fixtureUncertain;

	for (const owner of [...owners]) {
		try {
			await stopOwner(owner);
		} catch (error) {
			failures.push(error);
			ownersClosed = false;
		}
	}

	try {
		await sql?.close();
	} catch (error) {
		failures.push(error);
		ownersClosed = false;
	}

	if (ownersClosed) {
		try {
			await fixture?.close();
		} catch (error) {
			failures.push(error);
		}
	} else {
		failures.push(
			new Error('Application or SQL termination unconfirmed; security fixture retained'),
		);
	}

	for (const key of Object.keys(process.env)) {
		if (!(key in previousEnv)) {
			delete process.env[key];
		}
	}

	Object.assign(process.env, previousEnv);

	if (failures.length === 1) {
		throw failures[0];
	}

	if (failures.length > 1) {
		throw new AggregateError(failures, 'Security fixture cleanup failed');
	}
});

describe('Generated application security', () => {
	test('generated native binding owns the exact client address despite another local 401 service', async () => {
		expect(verifyAddressOwnership).toBeDefined();
		await verifyAddressOwnership?.();
	});
	afterEach(async () => {
		await sql.unsafe(
			'UPDATE users SET mfa_enabled = false, mfa_secret = NULL, mfa_last_totp_step = NULL, mfa_recovery_codes = NULL WHERE email = $1',
			['demo@example.com'],
		);
	});

	test('health is ok after migrate with tenant RLS enabled', async () => {
		const response = await fetch(`${origin}/health`, { redirect: 'manual' });

		if (response.status !== 200) {
			console.error(
				'Generated health diagnostics',
				JSON.stringify({
					responseUrl: response.url,
					contentType: response.headers.get('content-type'),
					server: response.headers.get('server'),
					body: await response.clone().text(),
					probes: await inspectHealth?.(),
				}),
			);
		}

		expect(response.status, await response.clone().text()).toBe(200);
		expect(await response.text()).toBe('ok');
	});

	test('Application request traffic uses the NOBYPASSRLS APP_DATABASE_URL role', async () => {
		const rows = (await runtimeQuery(
			`SELECT current_user AS rolname, r.rolsuper, r.rolbypassrls
       FROM pg_roles r WHERE r.rolname = current_user`,
		)) as Array<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>;

		expect(rows[0]?.rolname).toBe('strata_app');
		expect(rows[0]?.rolname).not.toBe('postgres');
		expect(rows[0]?.rolsuper).toBe(false);
		expect(rows[0]?.rolbypassrls).toBe(false);
		const health = await fetch(`${origin}/health`);

		expect(health.status).toBe(200);
	});

	test('live role denylist rejects a postgres runtime URL', async () => {
		const { assertRlsLiveDatabaseRole } = await import(
			fixture.resolve('@getstrata/bootstrap/secretsGuard')
		);

		const previousDatabaseUrl = process.env.DATABASE_URL;

		const previousAppUrl = process.env.APP_DATABASE_URL;

		const previousDriver = process.env.TENANCY_DRIVER;

		const previousAppEnv = process.env.APP_ENV;

		const migrationUrl = process.env.MIGRATION_DATABASE_URL?.trim();

		if (!migrationUrl) {
			throw new Error('MIGRATION_DATABASE_URL is required for the superuser runtime URL probe');
		}

		try {
			process.env.APP_ENV = 'local';
			process.env.TENANCY_DRIVER = 'rls';
			process.env.DATABASE_URL = migrationUrl;
			process.env.APP_DATABASE_URL = migrationUrl;
			let inspections = 0;

			await expect(
				assertRlsLiveDatabaseRole(
					{
						APP_ENV: 'local',
						TENANCY_DRIVER: 'rls',
						DATABASE_URL: migrationUrl,
						APP_DATABASE_URL: migrationUrl,
					},
					async () => {
						inspections++;
						throw new Error('URL denylist must reject before live inspection');
					},
				),
			).rejects.toThrow(/not postgres/);
			expect(inspections).toBe(0);
		} finally {
			restoreEnv('DATABASE_URL', previousDatabaseUrl);
			restoreEnv('APP_DATABASE_URL', previousAppUrl);
			restoreEnv('TENANCY_DRIVER', previousDriver);
			restoreEnv('APP_ENV', previousAppEnv);
		}
		const rows = (await runtimeQuery('SELECT current_user AS rolname')) as Array<{
			rolname: string;
		}>;

		expect(rows[0]?.rolname).toBe('strata_app');
	});

	test('live pg_roles inspect of the application request pool', async () => {
		expect(process.env.APP_ENV).toBe('local');
		expect(process.env.TENANCY_DRIVER).toBe('rls');
		const { assertRlsLiveDatabaseRole } = await import(
			fixture.resolve('@getstrata/bootstrap/secretsGuard')
		);

		const { POSTGRES_RUNTIME_ROLE_SQL } = await import(
			fixture.resolve('@getstrata/core/tenant/enableTenantRls')
		);

		const [role] = await runtimeQuery<LivePostgresRole>(POSTGRES_RUNTIME_ROLE_SQL);

		await expect(
			assertRlsLiveDatabaseRole({ ...process.env }, async () => role ?? null),
		).resolves.toBeUndefined();
		expect(role?.rolname).toBe('strata_app');
		expect(role?.rolsuper).toBe(false);
		expect(role?.rolbypassrls).toBe(false);
		expect(role?.owns_rls_tables).toBe(false);
		expect(role?.has_privileged_membership).toBe(false);
	});

	test('health requires the starter migration marker', async () => {
		const url = `${origin}/health`;

		try {
			const hidden = await sql.unsafe(
				"UPDATE framework_migrations SET name = 'e2e_hidden_starter_schema' WHERE name = '0001_starter_schema' RETURNING name",
			);

			expect(hidden).toEqual([{ name: 'e2e_hidden_starter_schema' }]);
			const missing = await waitForHealthStatus(url, 503);

			expect(missing.status).toBe(503);
			expect(await missing.text()).toBe('degraded');
		} finally {
			await sql.unsafe(
				"UPDATE framework_migrations SET name = '0001_starter_schema' WHERE name = 'e2e_hidden_starter_schema'",
			);
		}

		const restored = await waitForHealthStatus(url, 200);

		expect(restored.status).toBe(200);
		expect(await restored.text()).toBe('ok');
	});

	test('health requires read permission for the starter migration marker', async () => {
		const url = `${origin}/health`;

		try {
			await sql.unsafe('REVOKE SELECT ON framework_migrations FROM strata_app');
			const grants = await sql.unsafe(
				"SELECT has_table_privilege('strata_app', 'framework_migrations', 'SELECT') AS readable",
			);

			expect(grants).toEqual([{ readable: false }]);
			const unreadable = await waitForHealthStatus(url, 503);

			expect(unreadable.status).toBe(503);
			expect(await unreadable.text()).toBe('degraded');
		} finally {
			await sql.unsafe('GRANT SELECT ON framework_migrations TO strata_app');
		}

		const restored = await waitForHealthStatus(url, 200);

		expect(restored.status).toBe(200);
		expect(await restored.text()).toBe('ok');
	});

	test('cookie login requires CSRF and rejects supplied invalid Bearer without downgrade', async () => {
		const loginPage = await fetch(`${origin}/login`);

		const html = await loginPage.text();

		const csrf = /name="_token" value="([^"]+)"/.exec(html)?.[1] ?? '';

		const cookies = cookieHeader(loginPage);

		const skipped = await fetch(`${origin}/login`, {
			method: 'POST',
			headers: {
				cookie: cookies,
				origin,
				'content-type': 'application/x-www-form-urlencoded',
			},
			body: new URLSearchParams({
				email: 'demo@example.com',
				password: 'StrataDemo!ChangeMe',
			}),
			redirect: 'manual',
		});

		expect(skipped.status).toBe(403);

		const sessionsBefore = await sql.unsafe('SELECT id FROM sessions WHERE user_id = $1', [1]);

		const rejected = await fetch(`${origin}/login`, {
			method: 'POST',
			headers: {
				cookie: cookies,
				authorization: 'Bearer garbage',
				origin,
				'content-type': 'application/x-www-form-urlencoded',
			},
			body: new URLSearchParams({
				_token: csrf,
				email: 'demo@example.com',
				password: 'StrataDemo!ChangeMe',
			}),
			redirect: 'manual',
		});

		expect(rejected.status).toBe(401);
		expect(rejected.headers.get('location')).toBeNull();
		expect(
			rejected.headers.getSetCookie().some((value) => value.startsWith('strata_session=')),
		).toBe(false);
		expect(await sql.unsafe('SELECT id FROM sessions WHERE user_id = $1', [1])).toHaveLength(
			sessionsBefore.length,
		);
		const signedIn = await fetch(`${origin}/login`, {
			method: 'POST',
			headers: { cookie: cookies, origin, 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				_token: csrf,
				email: 'demo@example.com',
				password: 'StrataDemo!ChangeMe',
			}),
			redirect: 'manual',
		});

		expect(signedIn.status).toBe(302);
		expect(signedIn.headers.get('location')).toBe('/');
	});

	test('MFA enroll revokes existing sessions', async () => {
		const destination = '/account/mfa?source=protected';

		const requested = await fetch(new URL(destination, origin), { redirect: 'manual' });

		expect(requested.status).toBe(302);
		expect(requested.headers.get('location')).toBe(
			'/login?redirect=%2Faccount%2Fmfa%3Fsource%3Dprotected',
		);
		const loginPage = await fetch(`${origin}/login`);

		const html = await loginPage.text();

		const csrf = /name="_token" value="([^"]+)"/.exec(html)?.[1] ?? '';

		let cookies = cookieHeader(loginPage, cookieHeader(requested));

		const signedIn = await fetch(`${origin}/login`, {
			method: 'POST',
			headers: {
				cookie: cookies,
				origin,
				'content-type': 'application/x-www-form-urlencoded',
			},
			body: new URLSearchParams({
				_token: csrf,
				email: 'demo@example.com',
				password: 'StrataDemo!ChangeMe',
			}),
			redirect: 'manual',
		});

		expect(signedIn.status).toBe(302);
		expect(signedIn.headers.get('location')).toBe(destination);
		expect(
			signedIn.headers
				.getSetCookie()
				.some((cookie) => cookie.startsWith('strata_intended=') && cookie.includes('Max-Age=0')),
		).toBe(true);
		cookies = cookieHeader(signedIn, cookies);

		const confirmPage = await fetch(`${origin}/confirm-password?redirect=/account/mfa`, {
			headers: { cookie: cookies },
		});

		const confirmHtml = await confirmPage.text();

		const confirmCsrf = /name="_token" value="([^"]+)"/.exec(confirmHtml)?.[1] ?? '';

		cookies = cookieHeader(confirmPage, cookies);
		const confirmed = await fetch(`${origin}/confirm-password?redirect=/account/mfa`, {
			method: 'POST',
			headers: {
				cookie: cookies,
				origin,
				'content-type': 'application/x-www-form-urlencoded',
			},
			body: new URLSearchParams({
				_token: confirmCsrf,
				password: 'StrataDemo!ChangeMe',
			}),
			redirect: 'manual',
		});

		expect(confirmed.status).toBe(302);
		cookies = cookieHeader(confirmed, cookies);

		const setup = await getBrowserForm('/account/mfa', cookies);

		const previousSecret = formValue(setup.html, 'secret');

		const previousSetup = formValue(setup.html, 'setupToken');

		const loggedOut = await postBrowserForm('/logout', setup.cookies, setup.csrf, {});

		expect(loggedOut.status).toBe(302);
		const loggedOutCookies = cookieHeader(loggedOut, setup.cookies);

		const nextLogin = await getBrowserForm('/login', loggedOutCookies);

		expect(nextLogin.csrf).not.toBe(setup.csrf);
		const credentials = { email: 'demo@example.com', password: 'StrataDemo!ChangeMe' };

		const signedInAgain = await postBrowserForm(
			'/login',
			nextLogin.cookies,
			nextLogin.csrf,
			credentials,
		);

		expect(signedInAgain.status).toBe(302);
		const nextCookies = cookieHeader(signedInAgain, nextLogin.cookies);

		const confirmationPath = '/confirm-password?redirect=%2Faccount%2Fmfa';

		const confirmation = await getBrowserForm(confirmationPath, nextCookies);

		const challenge = await postBrowserForm(
			'/account/mfa',
			confirmation.cookies,
			confirmation.csrf,
			{
				setupToken: previousSetup,
				code: generateTotp(previousSecret),
			},
		);

		expect(challenge.status).toBe(302);
		expect(challenge.headers.get('location')).toBe(confirmationPath);
		const confirmedAgain = await postBrowserForm(
			confirmationPath,
			cookieHeader(challenge, confirmation.cookies),
			confirmation.csrf,
			{ password: credentials.password },
		);

		expect(confirmedAgain.status).toBe(302);
		expect(confirmedAgain.headers.get('location')).toBe('/account/mfa');
		const nextSetup = await getBrowserForm(
			'/account/mfa',
			cookieHeader(confirmedAgain, confirmation.cookies),
		);

		const secret = formValue(nextSetup.html, 'secret');

		const setupToken = formValue(nextSetup.html, 'setupToken');

		const otherDevice = await getBrowserForm('/login');

		const otherSession = await postBrowserForm(
			'/login',
			otherDevice.cookies,
			otherDevice.csrf,
			credentials,
		);

		expect(otherSession.status).toBe(302);
		const otherCookies = cookieHeader(otherSession, otherDevice.cookies);

		const sessionsBefore = await sql.unsafe<{ id: string }[]>(
			'SELECT id FROM sessions WHERE user_id = $1',
			[1],
		);

		expect(sessionsBefore.length).toBeGreaterThanOrEqual(2);
		const enrollmentCode = generateTotp(secret);

		const enrolled = await postBrowserForm('/account/mfa', nextSetup.cookies, nextSetup.csrf, {
			setupToken,
			code: enrollmentCode,
		});

		expect(enrolled.status).toBe(200);
		const enrolledHtml = await enrolled.text();

		expect(enrolledHtml.includes('Recovery codes')).toBe(true);
		const replacementCookies = cookieHeader(enrolled, nextSetup.cookies);

		expect(replacementCookies).not.toBe(nextSetup.cookies);
		const remaining = await sql.unsafe<{ id: string }[]>(
			'SELECT id FROM sessions WHERE user_id = $1',
			[1],
		);

		expect(remaining).toHaveLength(1);
		expect(sessionsBefore.some(({ id }) => id === remaining[0]?.id)).toBe(false);
		// The replacement session is signed in, and confirms the password before the page.
		const unconfirmed = await fetch(`${origin}/account/mfa`, {
			headers: { cookie: replacementCookies },
			redirect: 'manual',
		});

		expect(unconfirmed.status).toBe(302);
		expect(unconfirmed.headers.get('location')).toBe(confirmationPath);
		const prompt = await getBrowserForm(confirmationPath, replacementCookies);

		const reconfirmed = await postBrowserForm(confirmationPath, prompt.cookies, prompt.csrf, {
			password: credentials.password,
		});

		expect(reconfirmed.status).toBe(302);
		const replacement = await fetch(`${origin}/account/mfa`, {
			headers: { cookie: cookieHeader(reconfirmed, prompt.cookies) },
			redirect: 'manual',
		});

		expect(replacement.status).toBe(200);
		expect(await replacement.text()).toContain('Authenticator enabled');
		const revokedDevice = await fetch(`${origin}/api/v1/auth/me`, {
			headers: { cookie: otherCookies },
			redirect: 'manual',
		});

		expect(revokedDevice.status).toBe(401);
		cookies = nextSetup.cookies;

		const stale = await fetch(`${origin}/confirm-password`, {
			headers: { cookie: cookies },
			redirect: 'manual',
		});

		expect(stale.status).toBe(302);
		expect(stale.headers.get('location')).toBe('/login?redirect=%2Fconfirm-password');
		expect(await stale.text()).not.toContain('name="password"');
		expect(
			stale.headers
				.getSetCookie()
				.some(
					(value) => value.startsWith('strata_session=') && /;\s*max-age=0(?:;|$)/i.test(value),
				),
		).toBe(true);
		cookies = cookieHeader(stale, cookies);
		expect(cookies.split(';').some((value) => value.trim().startsWith('strata_session='))).toBe(
			false,
		);
		const retry = await fetch(new URL(destination, origin), { redirect: 'manual' });

		expect(retry.status).toBe(302);
		const cleanLogin = await getBrowserForm('/login', cookieHeader(retry, cookies));

		const pending = await postBrowserForm(
			'/login',
			cleanLogin.cookies,
			cleanLogin.csrf,
			credentials,
		);

		expect(pending.status).toBe(302);
		expect(pending.headers.get('location')).toBe('/login/mfa');
		const mfa = await getBrowserForm('/login/mfa', cookieHeader(pending, cleanLogin.cookies));

		const recovery = /<li><code>([^<]+)<\/code><\/li>/.exec(enrolledHtml)?.[1];

		expect(recovery).toBeTruthy();
		const mfaProof = (code: string) =>
			postBrowserForm('/login/mfa', mfa.cookies, mfa.csrf, { code });

		expect((await mfaProof(enrollmentCode)).status).toBe(422);
		const completed = await mfaProof(recovery ?? '');

		expect(completed.headers.get('location')).toBe(destination);
		expect(
			completed.headers
				.getSetCookie()
				.some((cookie) => cookie.startsWith('strata_intended=') && cookie.includes('Max-Age=0')),
		).toBe(true);

		await sql.unsafe(
			'UPDATE users SET mfa_enabled = false, mfa_secret = NULL, mfa_last_totp_step = NULL, mfa_recovery_codes = NULL, session_valid_after = NULL WHERE email = $1',
			['demo@example.com'],
		);
	});

	test('opaque token issuance requires CSRF and MFA when enabled', async () => {
		const secret = generateTotpSecret();

		await sql.unsafe(
			'UPDATE users SET mfa_enabled = true, mfa_secret = $1, mfa_last_totp_step = NULL WHERE email = $2',
			[protectMfaSecret(secret, createMfaSecretCodec(process.env)), 'demo@example.com'],
		);
		try {
			const unauthenticated = await fetch(`${origin}/api/v1/auth/tokens`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ email: 'demo@example.com', password: 'StrataDemo!ChangeMe' }),
			});

			expect(unauthenticated.status).toBe(403);

			const csrf = await jsonCsrfHeaders(origin);

			const missing = await fetch(`${origin}/api/v1/auth/tokens`, {
				method: 'POST',
				headers: csrf.headers,
				body: JSON.stringify({ email: 'demo@example.com', password: 'StrataDemo!ChangeMe' }),
			});

			expect(missing.status).toBe(401);

			const ok = await fetch(`${origin}/api/v1/auth/tokens`, {
				method: 'POST',
				headers: csrf.headers,
				body: JSON.stringify({
					email: 'demo@example.com',
					password: 'StrataDemo!ChangeMe',
					mfa_code: generateTotp(secret),
				}),
			});

			expect(ok.status).toBe(200);
			const minted = (await ok.json()) as { token?: string };

			expect(minted.token?.startsWith('strp_')).toBe(true);
			expect(ok.headers.getSetCookie().some((item) => item.startsWith('strata_session='))).toBe(
				false,
			);
		} finally {
			await sql.unsafe(
				'UPDATE users SET mfa_enabled = false, mfa_secret = NULL, mfa_last_totp_step = NULL WHERE email = $1',
				['demo@example.com'],
			);
		}
	});

	test('foreign Origin plus CSRF cookies does not mint a session', async () => {
		const csrf = await jsonCsrfHeaders(origin);

		const blocked = await fetch(`${origin}/api/v1/auth/login`, {
			method: 'POST',
			headers: {
				...csrf.headers,
				origin: 'https://evil.example',
			},
			body: JSON.stringify({ email: 'demo@example.com', password: 'StrataDemo!ChangeMe' }),
		});

		expect(blocked.status).toBe(403);
		expect(blocked.headers.getSetCookie().some((item) => item.startsWith('strata_session='))).toBe(
			false,
		);

		const tokenBlocked = await fetch(`${origin}/api/v1/auth/tokens`, {
			method: 'POST',
			headers: {
				...csrf.headers,
				origin: 'https://evil.example',
			},
			body: JSON.stringify({ email: 'demo@example.com', password: 'StrataDemo!ChangeMe' }),
		});

		expect(tokenBlocked.status).toBe(403);
	});

	test('cookie JSON login without Origin is 403', async () => {
		const csrf = await jsonCsrfHeaders(origin);

		const withoutOrigin = {
			'content-type': 'application/json',
			'x-csrf-token': csrf.token,
			cookie: csrf.cookie,
		};

		const login = await fetch(`${origin}/api/v1/auth/login`, {
			method: 'POST',
			headers: withoutOrigin,
			body: JSON.stringify({ email: 'demo@example.com', password: 'StrataDemo!ChangeMe' }),
		});

		expect(login.status).toBe(403);
		expect(login.headers.getSetCookie().some((item) => item.startsWith('strata_session='))).toBe(
			false,
		);

		const token = await fetch(`${origin}/api/v1/auth/tokens`, {
			method: 'POST',
			headers: withoutOrigin,
			body: JSON.stringify({ email: 'demo@example.com', password: 'StrataDemo!ChangeMe' }),
		});

		expect(token.status).toBe(403);
	});

	// Response identity headers only. This e2e is APP_ENV=local and is not a
	// GuestGuard production proof. That proof is tests/unit/authGuard.test.ts
	// "GuestGuard is always null in production even when AUTH_DEV_HEADERS is true".
	test('identity response headers are absent', async () => {
		const loginPage = await fetch(`${origin}/login`);

		const html = await loginPage.text();

		const csrf = /name="_token" value="([^"]+)"/.exec(html)?.[1] ?? '';

		const cookies = cookieHeader(loginPage);

		const signedIn = await fetch(`${origin}/login`, {
			method: 'POST',
			headers: {
				cookie: cookies,
				origin,
				'content-type': 'application/x-www-form-urlencoded',
			},
			body: new URLSearchParams({
				_token: csrf,
				email: 'demo@example.com',
				password: 'StrataDemo!ChangeMe',
			}),
			redirect: 'manual',
		});

		expect(signedIn.status).toBe(302);
		const session = cookieHeader(signedIn, cookies);

		const home = await fetch(`${origin}/`, { headers: { cookie: session } });

		expect(home.status).toBe(200);
		expect(home.headers.get('x-authenticated-user-id')).toBeNull();
		expect(home.headers.get('x-tenant-id')).toBeNull();
		expect(home.headers.get('x-tenant-region')).toBeNull();
	});

	test('MFA enroll stores enc:v2', async () => {
		const loginPage = await fetch(`${origin}/login`);

		const html = await loginPage.text();

		const csrf = /name="_token" value="([^"]+)"/.exec(html)?.[1] ?? '';

		let cookies = cookieHeader(loginPage);

		const signedIn = await fetch(`${origin}/login`, {
			method: 'POST',
			headers: {
				cookie: cookies,
				origin,
				'content-type': 'application/x-www-form-urlencoded',
			},
			body: new URLSearchParams({
				_token: csrf,
				email: 'demo@example.com',
				password: 'StrataDemo!ChangeMe',
			}),
			redirect: 'manual',
		});

		expect(signedIn.status).toBe(302);
		cookies = cookieHeader(signedIn, cookies);

		const confirmPage = await fetch(`${origin}/confirm-password?redirect=/account/mfa`, {
			headers: { cookie: cookies },
		});

		const confirmHtml = await confirmPage.text();

		const confirmCsrf = /name="_token" value="([^"]+)"/.exec(confirmHtml)?.[1] ?? '';

		cookies = cookieHeader(confirmPage, cookies);
		const confirmed = await fetch(`${origin}/confirm-password?redirect=/account/mfa`, {
			method: 'POST',
			headers: {
				cookie: cookies,
				origin,
				'content-type': 'application/x-www-form-urlencoded',
			},
			body: new URLSearchParams({
				_token: confirmCsrf,
				password: 'StrataDemo!ChangeMe',
			}),
			redirect: 'manual',
		});

		expect(confirmed.status).toBe(302);
		cookies = cookieHeader(confirmed, cookies);

		const setup = await getBrowserForm('/account/mfa', cookies);

		const secret = formValue(setup.html, 'secret');

		const setupToken = formValue(setup.html, 'setupToken');

		const denied = await postBrowserForm('/account/mfa', setup.cookies, setup.csrf, {
			setupToken,
			code: 'abcdef',
		});

		expect(denied.status).toBe(422);
		const rejectedSetup = await denied.text();

		expect(rejectedSetup.includes('Could not confirm that code. Check the current code')).toBe(
			true,
		);
		expect(rejectedSetup.includes('Recovery codes')).toBe(false);
		expect(
			await sql.unsafe('SELECT mfa_secret FROM users WHERE email = $1', ['demo@example.com']),
		).toEqual([{ mfa_secret: null }]);
		const enrolled = await postBrowserForm(
			'/account/mfa',
			cookieHeader(denied, setup.cookies),
			setup.csrf,
			{
				setupToken,
				code: generateTotp(secret),
			},
		);

		expect(enrolled.status).toBe(200);
		expect((await enrolled.text()).includes('Recovery codes')).toBe(true);

		const stored = (await sql.unsafe('SELECT mfa_secret FROM users WHERE email = $1', [
			'demo@example.com',
		])) as Array<{ mfa_secret: string | null }>;

		expect(stored[0]?.mfa_secret?.startsWith('enc:v2:')).toBe(true);

		await sql.unsafe(
			'UPDATE users SET mfa_enabled = false, mfa_secret = NULL, mfa_last_totp_step = NULL, mfa_recovery_codes = NULL, session_valid_after = NULL WHERE email = $1',
			['demo@example.com'],
		);
	});

	test('password reset works once and rejects the previous session', async () => {
		const loginPage = await fetch(`${origin}/login`);

		const html = await loginPage.text();

		const csrf = /name="_token" value="([^"]+)"/.exec(html)?.[1] ?? '';

		let cookies = cookieHeader(loginPage);

		const signedIn = await fetch(`${origin}/login`, {
			method: 'POST',
			headers: {
				cookie: cookies,
				origin,
				'content-type': 'application/x-www-form-urlencoded',
			},
			body: new URLSearchParams({
				_token: csrf,
				email: 'demo@example.com',
				password: 'StrataDemo!ChangeMe',
			}),
			redirect: 'manual',
		});

		expect(signedIn.status).toBe(302);
		const oldCookie = cookieHeader(signedIn, cookies);

		const recovery = await getBrowserForm('/forgot-password');

		const { STARTER_AUTH_SERVICES }: { STARTER_AUTH_SERVICES: ServiceToken<{ mail: MailSender }> } =
			await import(`${appRoot}/src/bootstrap/auth.ts`);

		const services = mainApp.context.container.resolve(STARTER_AUTH_SERVICES);

		const sent = Promise.withResolvers<MailMessage>();

		const mail = spyOn(services.mail, 'send').mockImplementation(async (message) => {
			sent.resolve(message);
		});

		let resetUrl: string;

		try {
			const forgot = await postBrowserForm('/forgot-password', recovery.cookies, recovery.csrf, {
				email: 'demo@example.com',
			});

			expect(forgot.status).toBe(302);
			const delivery = await sent.promise;

			expect(delivery.to).toBe('demo@example.com');
			resetUrl = delivery.body.trim().split('\n').at(-1) ?? '';
			const plain = new URL(resetUrl).searchParams.get('token') ?? '';

			expect(plain).not.toBe('');
			expect(
				await sql.unsafe(
					'SELECT token_hash FROM auth_one_time_tokens WHERE purpose = $1 AND user_id = $2',
					['password_reset', 1],
				),
			).toEqual([{ token_hash: hashOneTimeToken(plain, resolveTokenPepper(process.env)) }]);
		} finally {
			mail.mockRestore();
		}

		const resetParsed = new URL(resetUrl, origin);

		const resetPath = `${resetParsed.pathname}${resetParsed.search}`;

		const resetForm = await getBrowserForm(resetPath, recovery.cookies);

		const fields = { email: 'demo@example.com', password: 'StrataDemo!ChangeMe' };

		const reset = await postBrowserForm(resetPath, resetForm.cookies, resetForm.csrf, fields);

		expect(reset.status).toBe(302);
		expect(reset.headers.get('location')).toBe('/login');
		const reused = await postBrowserForm(
			resetPath,
			cookieHeader(reset, resetForm.cookies),
			resetForm.csrf,
			fields,
		);

		expect(reused.status).toBe(403);
		expect(await reused.text()).toContain('Invalid or expired reset link.');

		const remaining = (await sql.unsafe(
			'SELECT id FROM sessions WHERE user_id = $1',
			[1],
		)) as unknown[];

		expect(remaining).toHaveLength(0);

		const protectedPage = await fetch(`${origin}/confirm-password`, {
			headers: { cookie: oldCookie },
			redirect: 'manual',
		});

		expect(protectedPage.status).toBe(302);
		expect(protectedPage.headers.get('location')).toBe('/login?redirect=%2Fconfirm-password');
		expect(await protectedPage.text()).not.toContain('name="password"');
		expect(
			protectedPage.headers
				.getSetCookie()
				.some(
					(value) => value.startsWith('strata_session=') && /;\s*max-age=0(?:;|$)/i.test(value),
				),
		).toBe(true);
		cookies = cookieHeader(protectedPage, oldCookie);

		const loginAgainPage = await fetch(`${origin}/login`, {
			headers: { cookie: cookies },
			redirect: 'manual',
		});

		expect(loginAgainPage.status).toBe(200);
		const loginAgainHtml = await loginAgainPage.text();

		const loginAgainCsrf = /name="_token" value="([^"]+)"/.exec(loginAgainHtml)?.[1] ?? '';

		let freshCookies = cookieHeader(loginAgainPage, cookies);

		const signedInAgain = await fetch(`${origin}/login`, {
			method: 'POST',
			headers: {
				cookie: freshCookies,
				origin,
				'content-type': 'application/x-www-form-urlencoded',
			},
			body: new URLSearchParams({
				_token: loginAgainCsrf,
				email: 'demo@example.com',
				password: 'StrataDemo!ChangeMe',
			}),
			redirect: 'manual',
		});

		expect(signedInAgain.status).toBe(302);
		expect(signedInAgain.headers.get('location')).toBe('/');
		freshCookies = cookieHeader(signedInAgain, freshCookies);
		const newProtected = await fetch(`${origin}/confirm-password`, {
			headers: { cookie: freshCookies },
			redirect: 'manual',
		});

		expect(newProtected.status).toBe(200);
		const staleProtected = await fetch(`${origin}/confirm-password`, {
			headers: { cookie: oldCookie },
			redirect: 'manual',
		});

		expect(staleProtected.status).toBe(302);
		expect(staleProtected.headers.get('location')).toBe('/login?redirect=%2Fconfirm-password');
		expect(await staleProtected.text()).not.toContain('name="password"');
		expect(
			staleProtected.headers
				.getSetCookie()
				.some(
					(value) => value.startsWith('strata_session=') && /;\s*max-age=0(?:;|$)/i.test(value),
				),
		).toBe(true);
	});

	test('verify GET does not set a session cookie', async () => {
		const response = await fetch(`${origin}/email/verify`);

		expect(response.status).toBe(200);
		expect(response.headers.getSetCookie().some((item) => item.startsWith('strata_session='))).toBe(
			false,
		);
	});

	test('SCIM empty token is 401 and tenant tokens cannot read another tenant', async () => {
		expect((await fetch(`${origin}/scim/v2/Users`)).status).toBe(401);
		expect(
			(await fetch(`${origin}/scim/v2/Users`, { headers: { authorization: 'Bearer ' } })).status,
		).toBe(401);

		await sql.unsafe('INSERT INTO tenant (slug) VALUES ($1) ON CONFLICT DO NOTHING', ['other']);
		const tenants = (await sql.unsafe('SELECT id FROM tenant WHERE slug = $1', [
			'other',
		])) as Array<{
			id: number;
		}>;

		const otherId = tenants[0]?.id;

		if (!otherId) {
			throw new Error('SCIM fixture tenant allocation returned no identifier');
		}

		expect(otherId).toBeGreaterThan(1);

		await withOwner(
			{
				SCIM_TENANT_TOKENS: `1:strata-scim-tenant-1-production-length-token,${otherId}:strata-scim-tenant-2-production-length-token`,
			},
			async (app) => {
				const origin = app.server.url.origin;

				const created = await fetch(`${origin}/scim/v2/Users`, {
					method: 'POST',
					headers: {
						authorization: 'Bearer strata-scim-tenant-2-production-length-token',
						'content-type': 'application/scim+json',
					},
					body: JSON.stringify({
						schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
						userName: 'other-tenant@example.test',
					}),
				});

				expect(created.status).toBe(201);

				const list = await fetch(`${origin}/scim/v2/Users`, {
					headers: { authorization: 'Bearer strata-scim-tenant-1-production-length-token' },
				});

				expect(list.status).toBe(200);
				const body = (await list.json()) as { Resources: Array<{ userName: string }> };

				expect(body.Resources.some((row) => row.userName === 'other-tenant@example.test')).toBe(
					false,
				);

				const reverse = await fetch(`${origin}/scim/v2/Users`, {
					headers: { authorization: 'Bearer strata-scim-tenant-2-production-length-token' },
				});

				expect(reverse.status).toBe(200);
				const reverseBody = (await reverse.json()) as { Resources: Array<{ userName: string }> };

				expect(reverseBody.Resources.some((row) => row.userName === 'demo@example.com')).toBe(
					false,
				);
				expect(
					reverseBody.Resources.some((row) => row.userName === 'other-tenant@example.test'),
				).toBe(true);
			},
		);
	});

	test('metrics are hidden in staging without a token', async () => {
		const role = `strata_staging_${crypto.randomUUID().replaceAll('-', '')}`;

		const password = crypto.randomUUID().replaceAll('-', '');

		const stagingUrl = new URL(fixture.runtimeUrl);

		stagingUrl.username = role;
		stagingUrl.password = password;
		const database = decodeURIComponent(stagingUrl.pathname.slice(1));

		if (!database || !/^[A-Za-z0-9_]+$/.test(database)) {
			throw new Error('Unsafe staging fixture database name');
		}

		const initialOwners = new Set(owners);

		const failures: unknown[] = [];

		let roleAttempted = false;

		let roleCreated = false;

		let credentialProbe: Bun.SQL | undefined;

		let probeClosed = true;

		try {
			expect(
				await sql.unsafe('SELECT rolname FROM pg_roles WHERE rolname=$1', [role]),
			).toHaveLength(0);
			roleAttempted = true;
			await sql.unsafe(
				`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`,
			);
			roleCreated = true;
			await grantPostgresAppRolePrivileges(sql, {
				database,
				role,
				rls: true,
				runtimeGrants: await generatedRuntimeGrants(appRoot),
			});
			credentialProbe = new Bun.SQL(postgresUrlOptions(stagingUrl.toString()));
			probeClosed = false;
			const rows = await credentialProbe.unsafe(
				'SELECT current_user AS rolname, r.rolsuper, r.rolbypassrls FROM pg_roles r WHERE r.rolname=current_user',
			);

			expect(rows).toEqual([{ rolname: role, rolsuper: false, rolbypassrls: false }]);
			await withOwner(
				{
					APP_ENV: 'staging',
					DATABASE_URL: stagingUrl.toString(),
					APP_DATABASE_URL: stagingUrl.toString(),
					MIGRATION_DATABASE_URL: undefined,
					RLS_TEST_DATABASE_URL: undefined,
					POSTGRES_PASSWORD: undefined,
					STRATA_APP_PASSWORD: undefined,
					CACHE_DRIVER: 'array',
					QUEUE_DRIVER: 'sync',
					REDIS_URL: undefined,
					APP_URL: 'https://security.example.test',
					METRICS_TOKEN: undefined,
					API_TOKEN_DEFAULT_EXPIRY_DAYS: '30',
					ADMIN_API_TOKEN: undefined,
					MEMBER_API_TOKEN: undefined,
					STRIPE_WEBHOOK_SECRET: undefined,
					SESSION_SECRET: 'a7bd4c015b82484ba27e06788fe79bd3451a',
					TOKEN_HASH_PEPPER: 'security-owned-pepper-7a29c-0f3e5d9b14c2',
					KMS_ENCRYPTION_KEYRING: encryptionKeyring(Buffer.alloc(32, 29).toString('base64')),
					MAIL_ALLOW_LOG_IN_PRODUCTION: 'true',
					OAUTH_STATE_SECRET: 'a7bd4c015b82484ba27e06788fe79bd3451c',
					SCIM_BEARER_TOKEN: 'security-owned-scim-7a29c-rotated-fixture',
				},
				async (app) => {
					const actual = await app.invoke(commandEnvelope, ({ database }) =>
						database.execute<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>({
							text: 'SELECT current_user AS rolname, r.rolsuper, r.rolbypassrls FROM pg_roles r WHERE r.rolname=current_user',
							params: [],
						}),
					);

					expect(actual).toEqual([{ rolname: role, rolsuper: false, rolbypassrls: false }]);
					const metrics = await fetch(new URL('/metrics', app.server.url));

					expect(metrics.status).toBe(404);
					expect(await metrics.text()).toBe('Not Found');
					const {
						STARTER_AUTH_SERVICES,
					}: {
						STARTER_AUTH_SERVICES: ServiceToken<{
							config: { sessionCookie: { cookieName: string; production: boolean } };
						}>;
					} = await import(`${appRoot}/src/bootstrap/auth.ts`);

					const cookie = app.context.container.resolve(STARTER_AUTH_SERVICES).config.sessionCookie;

					const name = sessionBrowserCookieName(cookie.cookieName, true);

					const invalidHeaders = {
						host: 'security.example.test',
						cookie: `${name}=invalid-session`,
					};

					const protectedPage = await fetch(new URL('/api/v1/auth/me', app.server.url), {
						headers: invalidHeaders,
						redirect: 'manual',
					});

					expect(protectedPage.status).toBe(401);
					const login = await fetch(new URL('/login', app.server.url), {
						headers: invalidHeaders,
						redirect: 'manual',
					});

					expect(login.status).toBe(200);
					expect((await login.text()).includes('name="password"')).toBe(true);
					const clearingCookie = login.headers
						.getSetCookie()
						.find((header) => header.startsWith(`${name}=`));

					expect(clearingCookie).toContain('Max-Age=0');
					expect(clearingCookie).toContain('Secure');
				},
			);
		} catch (error) {
			failures.push(error);
		}
		const applicationClosed = [...owners].every((owner) => initialOwners.has(owner));

		if (applicationClosed && credentialProbe) {
			try {
				await credentialProbe.close();
				probeClosed = true;
			} catch (error) {
				failures.push(error);
			}
		}

		if (roleAttempted && applicationClosed && probeClosed) {
			try {
				const present = await sql.unsafe('SELECT rolname FROM pg_roles WHERE rolname=$1', [role]);

				if (present.length) {
					if (!roleCreated) {
						throw new Error(`Staging role creation outcome uncertain; retained: ${role}`);
					}

					await sql.unsafe(`DROP OWNED BY ${role}`);
					await sql.unsafe(`DROP ROLE ${role}`);
				}

				expect(
					await sql.unsafe('SELECT rolname FROM pg_roles WHERE rolname=$1', [role]),
				).toHaveLength(0);
			} catch (error) {
				fixtureUncertain = true;
				failures.push(error);
			}
		}

		if (!applicationClosed || !probeClosed) {
			fixtureUncertain = true;
			failures.push(
				new Error(
					`Staging app/client termination unconfirmed; owned role and fixture retained: ${role}`,
				),
			);
		}

		if (failures.length === 1) {
			throw failures[0];
		}

		if (failures.length > 1) {
			throw new AggregateError(failures, 'Staging metrics case and owned cleanup failed');
		}
	});

	test('registration flag returns 404 and static traversal is 404', async () => {
		await withOwner({ FEATURE_REGISTRATION: 'false' }, async (app) => {
			expect((await fetch(new URL('/register', app.server.url))).status).toBe(404);
		});
		expect((await fetch(`${origin}/assets/../../package.json`)).status).toBe(404);
	});

	test('IdP-shaped ACS POST requires browser state and validates assertions before login or MFA', async () => {
		const address = await reserveAddress();

		const origin = address.origin;

		const fixture = await createSignedSamlResponse({
			audience: 'https://strata.test/saml/metadata',
			destination: `${origin}/auth/saml/acs`,
		});

		await withOwner(
			{
				FEATURE_SAML: 'true',
				SAML_IDP_SSO_URL: 'https://idp.example.test/sso',
				SAML_IDP_CERT: fixture.cert,
				SAML_SP_ENTITY_ID: 'https://strata.test/saml/metadata',
				SAML_ACS_URL: `${origin}/auth/saml/acs`,
				SAML_IDP_ISSUER: 'https://idp.example.test/metadata',
				APP_URL: origin,
			},
			async () => {
				const failures: unknown[] = [];

				try {
					const startFlow = async () => {
						const response = await fetch(`${origin}/auth/saml`, { redirect: 'manual' });

						expect(response.status).toBe(302);
						const url = response.headers.get('location') ?? '';

						return {
							response,
							requestId: samlFixtureRequestId(url),
							relay: new URL(url).searchParams.get('RelayState') ?? '',
						};
					};

					const idpHeaders = { ...idpShapedHeaders(), accept: 'application/json' };

					const signedFixture = (
						flow: Awaited<ReturnType<typeof startFlow>>,
						overrides: Parameters<typeof createSignedSamlResponse>[0] = {},
					) =>
						createSignedSamlResponse({
							audience: 'https://strata.test/saml/metadata',
							destination: `${origin}/auth/saml/acs`,
							cert: fixture.cert,
							privateKey: fixture.privateKey,
							requestId: flow.requestId,
							...overrides,
						});

					const flow = await startFlow();

					const start = flow.response;

					expect(start.status).toBe(302);
					const relayState =
						new URL(start.headers.get('location') ?? '').searchParams.get('RelayState') ?? '';

					expect(relayState.length).toBeGreaterThan(0);
					const stateCookie = start.headers
						.getSetCookie()
						.find((item) => item.startsWith(`saml_state_${relayState}=`));

					expect(stateCookie).toBeDefined();
					expect(stateCookie).toContain('SameSite=None');
					expect(stateCookie).toContain('Secure');
					expect(stateCookie).toContain('HttpOnly');
					// Loopback HTTP does not model browser TLS cookie delivery. Send only
					// the transient SAML cookie; no session or ordinary CSRF cookie is needed.
					const stateHeaders = {
						...idpHeaders,
						cookie: stateCookie?.split(';')[0] ?? '',
					};

					for (const options of [
						{ signed: false as const },
						{ audience: 'https://other.test/metadata' },
						{ issuer: 'https://other.example/idp' },
					]) {
						const next = await startFlow();

						const response = await signedFixture(next, options);

						const refused = await fetch(`${origin}/auth/saml/acs`, {
							method: 'POST',
							headers: { ...idpHeaders, cookie: cookieHeader(next.response) },
							body: new URLSearchParams({
								SAMLResponse: response.responseB64,
								RelayState: next.relay,
							}),
						});

						expect(refused.status).toBe(400);
						expect(await refused.json()).toEqual({ error: 'Invalid SAML response.' });
					}

					const cookielessFlow = await startFlow();

					const cookielessStart = cookielessFlow.response;

					const cookielessRelay = cookielessFlow.relay;

					const cookielessFixture = await signedFixture(cookielessFlow, {
						email: 'demo@example.com',
					});

					const cookieless = await fetch(`${origin}/auth/saml/acs`, {
						method: 'POST',
						headers: idpHeaders,
						body: new URLSearchParams({
							SAMLResponse: cookielessFixture.responseB64,
							RelayState: cookielessRelay,
						}),
						redirect: 'manual',
					});

					expect(cookieless.status).toBe(403);
					expect(await cookieless.json()).toEqual({ error: 'Invalid SAML state.' });
					expect(cookieHeader(cookieless)).not.toContain('strata_session=');

					const postValidAssertion = (cookie: string) =>
						fetch(`${origin}/auth/saml/acs`, {
							method: 'POST',
							headers: { ...idpHeaders, cookie },
							body: new URLSearchParams({
								SAMLResponse: cookielessFixture.responseB64,
								RelayState: cookielessRelay,
							}),
							redirect: 'manual',
						});

					const wrongBrowser = await postValidAssertion(stateHeaders.cookie);

					expect(wrongBrowser.status).toBe(403);
					expect(await wrongBrowser.json()).toEqual({ error: 'Invalid SAML state.' });
					expect(cookieHeader(wrongBrowser)).not.toContain('strata_session=');

					const binding = enterpriseIdentityBinding(
						1,
						'saml',
						JSON.stringify([
							'https://idp.example.test/metadata',
							'https://strata.test/saml/metadata',
							'',
							'',
						]),
						'sample-persistent-subject',
					);

					await sql.unsafe(
						"INSERT INTO auth_external_identities (binding_key, provider_key, workspace_id, user_id) SELECT $1,$2,1,id FROM users WHERE email = 'demo@example.com'",
						[binding.bindingKey, binding.providerKey],
					);

					const bound = await postValidAssertion(cookieHeader(cookielessStart));

					expect(bound.status).toBe(302);
					expect(bound.headers.get('location')).toBe('/');
					expect(cookieHeader(bound)).toContain('strata_session=');
					expect(cookieHeader(bound)).not.toContain('saml_state_');

					const secret = generateTotpSecret();

					await sql.unsafe(
						'UPDATE users SET mfa_enabled = true, mfa_secret = $1, mfa_last_totp_step = NULL WHERE email = $2',
						[protectMfaSecret(secret, createMfaSecretCodec(process.env)), 'demo@example.com'],
					);
					const mfaFlow = await startFlow();

					const mfaStart = mfaFlow.response;

					const mfaRelay = mfaFlow.relay;

					const mfaFixture = await signedFixture(mfaFlow, { email: 'demo@example.com' });

					const mfaAcs = await fetch(`${origin}/auth/saml/acs`, {
						method: 'POST',
						headers: { ...idpHeaders, cookie: cookieHeader(mfaStart) },
						body: new URLSearchParams({
							SAMLResponse: mfaFixture.responseB64,
							RelayState: mfaRelay,
						}),
						redirect: 'manual',
					});

					expect(mfaAcs.status).toBe(302);
					expect(mfaAcs.headers.get('location')).toBe('/login/mfa');
					expect(
						mfaAcs.headers.getSetCookie().some((item) => item.startsWith('strata_mfa_pending=')),
					).toBe(true);
				} catch (error) {
					failures.push(error);
				}
				try {
					await sql.unsafe(
						'UPDATE users SET mfa_enabled = false, mfa_secret = NULL, mfa_last_totp_step = NULL WHERE email = $1',
						['demo@example.com'],
					);
				} catch (error) {
					failures.push(error);
				}

				if (failures.length === 1) {
					throw failures[0];
				}

				if (failures.length > 1) {
					throw new AggregateError(failures, 'SAML case and cleanup failed');
				}
			},
			address.port,
		);
	});

	test('API token issuance requires CSRF and the JWT mint route is gone', async () => {
		const blocked = await fetch(`${origin}/api/v1/auth/tokens`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ email: 'demo@example.com', password: 'StrataDemo!ChangeMe' }),
		});

		expect(blocked.status).toBe(403);

		const csrf = await jsonCsrfHeaders(origin);

		const minted = await fetch(`${origin}/api/v1/auth/tokens`, {
			method: 'POST',
			headers: csrf.headers,
			body: JSON.stringify({ email: 'demo@example.com', password: 'StrataDemo!ChangeMe' }),
		});

		expect(minted.status).toBe(200);
		const body = (await minted.json()) as { token: string };

		expect(body.token.startsWith('strp_')).toBe(true);

		// Starters no longer generate the JWT mint route.
		const removed = await fetch(`${origin}/api/auth/token`, {
			method: 'POST',
			headers: csrf.headers,
			body: JSON.stringify({ email: 'demo@example.com', password: 'StrataDemo!ChangeMe' }),
		});

		expect(removed.status).toBe(404);
	});

	test('cookie login still works for a user in another tenant', async () => {
		await sql.unsafe('INSERT INTO tenant (slug) VALUES ($1) ON CONFLICT (slug) DO NOTHING', [
			'second',
		]);
		const tenants = (await sql.unsafe('SELECT id FROM tenant WHERE slug = $1', [
			'second',
		])) as Array<{ id: number }>;

		const tenantId = tenants[0]?.id;

		expect(tenantId).toBeTruthy();
		const demo = (await sql.unsafe('SELECT password FROM users WHERE email = $1', [
			'demo@example.com',
		])) as Array<{ password: string }>;

		await sql.unsafe(
			'INSERT INTO users (name, email, email_lookup, password, is_admin, tenant_id, email_verified_at) VALUES ($1, $2, LOWER(TRIM($2)), $3, false, $4, $5) ON CONFLICT (email) DO UPDATE SET tenant_id = $4, password = $3',
			[
				'Second Tenant',
				'second-tenant@example.test',
				demo[0]?.password,
				tenantId,
				new Date().toISOString(),
			],
		);

		const loginPage = await fetch(`${origin}/login`);

		const html = await loginPage.text();

		const csrf = /name="_token" value="([^"]+)"/.exec(html)?.[1] ?? '';

		const cookies = cookieHeader(loginPage);

		const signedIn = await fetch(`${origin}/login`, {
			method: 'POST',
			headers: {
				cookie: cookies,
				origin,
				'content-type': 'application/x-www-form-urlencoded',
			},
			body: new URLSearchParams({
				_token: csrf,
				email: 'second-tenant@example.test',
				password: 'StrataDemo!ChangeMe',
			}),
			redirect: 'manual',
		});

		expect(signedIn.status).toBe(302);
		expect(signedIn.headers.get('location')).toBe('/');
		const userRows = (await sql.unsafe('SELECT id FROM users WHERE email = $1', [
			'second-tenant@example.test',
		])) as Array<{ id: number }>;

		const sessions = (await sql.unsafe('SELECT id FROM sessions WHERE user_id = $1', [
			userRows[0]?.id,
		])) as unknown[];

		expect(sessions.length).toBeGreaterThan(0);
	});

	test('identifier bypass cannot SELECT every user', async () => {
		const identify = (identifier: string, text: string, params: readonly unknown[] = []) =>
			mainApp.invoke(commandEnvelope, ({ database, policy }) =>
				policy.run(database, { kind: 'identifier', identifier }, (child) =>
					child.execute<{ email: string }>({ text, params }),
				),
			);

		const leaked = await identify('x', 'SELECT email FROM users');

		expect(leaked.some((row) => row.email === 'demo@example.com')).toBe(false);
		expect(leaked.some((row) => row.email === 'rls-other@example.test')).toBe(false);
		const pinned = await identify('demo@example.com', 'SELECT email FROM users WHERE email=$1', [
			'demo@example.com',
		]);

		expect(pinned).toEqual([{ email: 'demo@example.com' }]);

		const loginPage = await fetch(`${origin}/login`);

		const html = await loginPage.text();

		const csrf = /name="_token" value="([^"]+)"/.exec(html)?.[1] ?? '';

		const cookies = cookieHeader(loginPage);

		const signedIn = await fetch(`${origin}/login`, {
			method: 'POST',
			headers: {
				cookie: cookies,
				origin,
				'content-type': 'application/x-www-form-urlencoded',
			},
			body: new URLSearchParams({
				_token: csrf,
				email: 'demo@example.com',
				password: 'StrataDemo!ChangeMe',
			}),
			redirect: 'manual',
		});

		expect(signedIn.status).toBe(302);
		expect(signedIn.headers.get('location')).toBe('/');
	});

	test('a transaction-local legacy flag grants no access and resets on checkout', async () => {
		const inside = await mainApp.invoke(commandEnvelope, ({ database }) =>
			database.transaction(async (child) => {
				await child.execute({
					text: "SELECT set_config('app.bypass_rls','true',true)",
					params: [],
				});

				return child.execute<{ bypass: string | null; visible: number }>({
					text: "SELECT current_setting('app.bypass_rls',true) AS bypass, count(*)::int AS visible FROM users",
					params: [],
				});
			}),
		);

		expect(inside[0]?.visible).toBe(0);

		expect(inside[0]?.bypass).toBe('true');
		const after = await runtimeQuery<{ bypass: string | null }>(
			"SELECT current_setting('app.bypass_rls',true) AS bypass",
		);

		expect(after[0]?.bypass).not.toBe('true');

		const loginPage = await fetch(`${origin}/login`);

		const html = await loginPage.text();

		const csrf = /name="_token" value="([^"]+)"/.exec(html)?.[1] ?? '';

		const cookies = cookieHeader(loginPage);

		const signedIn = await fetch(`${origin}/login`, {
			method: 'POST',
			headers: {
				cookie: cookies,
				origin,
				'content-type': 'application/x-www-form-urlencoded',
			},
			body: new URLSearchParams({
				_token: csrf,
				email: 'demo@example.com',
				password: 'StrataDemo!ChangeMe',
			}),
			redirect: 'manual',
		});

		expect(signedIn.status).toBe(302);
	});

	test('FORCE RLS hides other-tenant users, sessions, and api_tokens from a NOBYPASSRLS login role', async () => {
		const role = `strata_e2e_${crypto.randomUUID().replaceAll('-', '')}`;

		const password = 'strata-app-e2e-secret';

		const databases = (await sql.unsafe('SELECT current_database() AS name')) as Array<{
			name: string;
		}>;

		const database = databases[0]?.name;

		if (!database || database.replace(/[^A-Za-z0-9_]/g, '') !== database) {
			throw new Error(`Refusing GRANT CONNECT on unsafe database name: ${database}`);
		}

		const failures: unknown[] = [];

		let roleAttempted = false;

		let roleCreated = false;

		let probe: Bun.SQL | undefined;

		let probeClosed = true;

		try {
			expect(
				await sql.unsafe('SELECT rolname FROM pg_roles WHERE rolname=$1', [role]),
			).toHaveLength(0);
			roleAttempted = true;
			await sql.unsafe(
				`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`,
			);
			roleCreated = true;
			await sql.unsafe(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
			await sql.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
			await sql.unsafe(`GRANT SELECT ON users, sessions, api_tokens TO ${role}`);

			const attrs = (await sql.unsafe(
				'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1',
				[role],
			)) as Array<{ rolsuper: boolean; rolbypassrls: boolean }>;

			expect(attrs[0]?.rolsuper).toBe(false);
			expect(attrs[0]?.rolbypassrls).toBe(false);

			await sql.unsafe('INSERT INTO tenant (slug) VALUES ($1) ON CONFLICT (slug) DO NOTHING', [
				'rls-probe',
			]);
			const tenants = (await sql.unsafe('SELECT id FROM tenant WHERE slug = $1', [
				'rls-probe',
			])) as Array<{ id: number }>;

			const otherTenantId = tenants[0]?.id;

			const demo = (await sql.unsafe('SELECT id, password FROM users WHERE email = $1', [
				'demo@example.com',
			])) as Array<{ id: number; password: string }>;

			await sql.unsafe(
				'INSERT INTO users (name, email, email_lookup, password, is_admin, tenant_id, email_verified_at) VALUES ($1, $2, LOWER(TRIM($2)), $3, false, $4, $5) ON CONFLICT (email) DO UPDATE SET tenant_id = $4, password = $3',
				[
					'RLS Probe Other',
					'rls-other@example.test',
					demo[0]?.password,
					otherTenantId,
					new Date().toISOString(),
				],
			);
			const otherUsers = (await sql.unsafe('SELECT id FROM users WHERE email = $1', [
				'rls-other@example.test',
			])) as Array<{ id: number }>;

			const otherUserId = otherUsers[0]?.id;

			const sameUserId = demo[0]?.id;

			expect(otherUserId).toBeTruthy();
			expect(sameUserId).toBeTruthy();
			await sql.unsafe(
				`INSERT INTO workspace_memberships (tenant_id, user_id, role, status)
				 VALUES ($1, $2, 'member', 'active'), (1, $3, 'member', 'active')
				 ON CONFLICT (tenant_id, user_id) DO NOTHING`,
				[otherTenantId, otherUserId, sameUserId],
			);

			await sql.unsafe(
				'INSERT INTO sessions (id, user_id, expires_at) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET user_id = $2',
				['rls-other-session', otherUserId, new Date(Date.now() + 3600_000).toISOString()],
			);
			await sql.unsafe(
				'INSERT INTO sessions (id, user_id, expires_at) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET user_id = $2',
				['rls-same-session', sameUserId, new Date(Date.now() + 3600_000).toISOString()],
			);
			await sql.unsafe(
				'INSERT INTO api_tokens (user_id, name, token_hash, tenant_id) VALUES ($1, $2, $3, $4) ON CONFLICT (token_hash) DO UPDATE SET user_id = $1, tenant_id = $4',
				[otherUserId, 'rls-other-token', 'rls-other-token-hash', otherTenantId],
			);
			await sql.unsafe(
				'INSERT INTO api_tokens (user_id, name, token_hash, tenant_id) VALUES ($1, $2, $3, $4) ON CONFLICT (token_hash) DO UPDATE SET user_id = $1, tenant_id = $4',
				[sameUserId, 'rls-same-token', 'rls-same-token-hash', 1],
			);

			const asSuperuserUsers = (await sql.unsafe('SELECT email FROM users WHERE email = $1', [
				'rls-other@example.test',
			])) as Array<{ email: string }>;

			expect(asSuperuserUsers).toHaveLength(1);
			const asSuperuserSessions = (await sql.unsafe('SELECT id FROM sessions WHERE id = $1', [
				'rls-other-session',
			])) as Array<{ id: string }>;

			expect(asSuperuserSessions).toHaveLength(1);
			const asSuperuserTokens = (await sql.unsafe(
				'SELECT name FROM api_tokens WHERE token_hash = $1',
				['rls-other-token-hash'],
			)) as Array<{ name: string }>;

			expect(asSuperuserTokens).toHaveLength(1);

			const appUrl = process.env.APP_DATABASE_URL?.trim();

			if (!appUrl) {
				throw new Error('APP_DATABASE_URL is required for the RLS login probe');
			}

			const probeUrl = new URL(appUrl);

			probeUrl.username = role;
			probeUrl.password = password;
			probe = new Bun.SQL(postgresUrlOptions(probeUrl.toString()));
			probeClosed = false;
			await probe.begin(async (appSql) => {
				await appSql.unsafe("SELECT set_config('app.tenant_id', $1, false)", ['1']);
				await appSql.unsafe("SELECT set_config('app.bypass_rls', $1, false)", ['false']);
				expect(
					(await appSql.unsafe('SELECT email FROM users WHERE email = $1', [
						'rls-other@example.test',
					])) as unknown[],
				).toHaveLength(0);
				expect(
					(await appSql.unsafe('SELECT email FROM users WHERE email = $1', [
						'demo@example.com',
					])) as Array<{ email: string }>,
				).toEqual(expect.arrayContaining([{ email: 'demo@example.com' }]));
				expect(
					(await appSql.unsafe('SELECT id FROM sessions WHERE id = $1', [
						'rls-other-session',
					])) as unknown[],
				).toHaveLength(0);
				expect(
					(await appSql.unsafe('SELECT id FROM sessions WHERE id = $1', [
						'rls-same-session',
					])) as Array<{
						id: string;
					}>,
				).toEqual([{ id: 'rls-same-session' }]);
				expect(
					(await appSql.unsafe('SELECT name FROM api_tokens WHERE token_hash = $1', [
						'rls-other-token-hash',
					])) as unknown[],
				).toHaveLength(0);
				expect(
					(await appSql.unsafe('SELECT name FROM api_tokens WHERE token_hash = $1', [
						'rls-same-token-hash',
					])) as Array<{ name: string }>,
				).toEqual([{ name: 'rls-same-token' }]);
			});
		} catch (error) {
			failures.push(error);
		}

		if (probe) {
			try {
				await probe.close();
				probeClosed = true;
			} catch (error) {
				failures.push(error);
			}
		}

		if (roleAttempted && probeClosed) {
			try {
				const present = await sql.unsafe('SELECT rolname FROM pg_roles WHERE rolname=$1', [role]);

				if (present.length) {
					if (!roleCreated) {
						fixtureUncertain = true;
						throw new Error(
							`Role creation outcome uncertain; unique attempted role retained: ${role}`,
						);
					}

					await sql.unsafe(`DROP OWNED BY ${role}`);
					await sql.unsafe(`DROP ROLE ${role}`);
				}

				expect(
					await sql.unsafe('SELECT rolname FROM pg_roles WHERE rolname=$1', [role]),
				).toHaveLength(0);
			} catch (error) {
				fixtureUncertain = true;
				failures.push(error);
			}
		}

		if (!probeClosed) {
			fixtureUncertain = true;
			failures.push(new Error(`Probe SQL termination unconfirmed; owned role retained: ${role}`));
		}

		if (failures.length === 1) {
			throw failures[0];
		}

		if (failures.length > 1) {
			throw new AggregateError(failures, 'FORCE RLS probe and cleanup failed');
		}
	});
});

function restoreEnv(name: string, value: string | undefined) {
	if (value === undefined) {
		delete process.env[name];
	} else {
		process.env[name] = value;
	}
}
