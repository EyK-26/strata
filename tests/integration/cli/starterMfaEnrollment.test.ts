import { afterEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BootstrappedApp } from '@getstrata/bootstrap/application';
import {
	changeWorkspaceMember,
	createWorkspacePolicy,
	runWorkspaceAction,
} from '@getstrata/bootstrap/membershipService';
import { hashPassword } from '@getstrata/core/auth/password';
import { resolveTokenPepper } from '@getstrata/core/auth/tokenHash';
import type { ExecutionActor } from '@getstrata/core/contracts/application';
import type {
	ExecutionPersistence,
	ScopedPolicy,
	SelectedSession,
} from '@getstrata/core/contracts/persistence';
import { createFieldEncryptionCodec } from '@getstrata/core/crypto/fieldEncryption';
import { createMfaSecretCodec, revealMfaSecret } from '@getstrata/core/crypto/mfaSecret';
import type { Model } from '@getstrata/core/database/model';
import type { MailMessage } from '@getstrata/core/mail/mailer';
import { createIdentityQueue } from '@getstrata/core/queue/createAppQueue';
import { Job, type JobContext } from '@getstrata/core/queue/job';
import { hashRecoveryCode } from '@getstrata/core/security/recoveryCodes';
import { generateTotp } from '@getstrata/core/security/totp';
import { SQL } from 'bun';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';
import { bootOnFreePort } from '../../helpers/freePort.ts';
import { csrfCookieValue, jsonCsrfHeaders, mergeCookies } from '../../helpers/jsonCsrf';
import { createOperationsRole } from '../../helpers/operationsRole';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';
import { installGeneratedAppDependencies, repoRoot } from '../../unit/cli/helpers';

type FixtureUserRow = Record<string, unknown> & {
	id: number;
	name: string;
	email: string;
	password: string;
	mfa_secret: string | null;
	mfa_recovery_codes: string;
	mfa_enabled: boolean;
	auth_version: number;
	session_valid_after: Date | string | null;
	tenant_id: number;
};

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

/** The generated app's account email columns under this fixture's keyring. */
async function accountEmails(
	app: string,
): Promise<(email: string) => { email: string; email_lookup: string }> {
	const { accounts } = await import(join(app, 'src/bootstrap/authDirectory.ts'));

	const emails = accounts.bindEmails(createFieldEncryptionCodec(process.env));

	return (email) => {
		const columns: unknown = emails.emailColumns(email);

		if (
			!columns ||
			typeof columns !== 'object' ||
			!('email' in columns) ||
			!('email_lookup' in columns) ||
			typeof columns.email !== 'string' ||
			typeof columns.email_lookup !== 'string'
		) {
			throw new Error('Expected stored email columns');
		}

		return { email: columns.email, email_lookup: columns.email_lookup };
	};
}

async function withApp(
	tenancy: 'none' | 'rls',
	verify: (app: string, admin: SQL) => Promise<void>,
	frontend: 'react' | 'api' = 'react',
	features: readonly string[] = [],
) {
	const root = await mkdtemp(join(tmpdir(), 'strata-mfa-enroll-'));

	const name = `mfa_enroll_${crypto.randomUUID().replaceAll('-', '')}`;

	let control: SQL | undefined, admin: SQL | undefined;

	let created = false;

	let operations: Awaited<ReturnType<typeof createOperationsRole>> | undefined;

	try {
		const flags = parseFixtureArgs([
			'app',
			`--frontend=${frontend}`,
			`--tenancy=${tenancy}`,
			'--api-tokens',
			'--mfa',
			'--email-verification',
			...features,
			'--yes',
		]);

		const app = join(root, 'app');

		generateProject({
			projectName: 'app',
			targetDir: app,
			layers: fixtureLayers(flags),
			templateRoot: resolveTemplateRoot(),
		});
		const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));

		for (const part of ['core', 'bootstrap', 'cli']) {
			pkg.dependencies[`@getstrata/${part}`] = `file:${join(repoRoot, `packages/strata-${part}`)}`;
		}

		await writeFile(join(app, 'package.json'), JSON.stringify(pkg));
		installGeneratedAppDependencies(app);
		process.chdir(app);
		Object.assign(process.env, {
			APP_ENV: 'local',
			APP_KEY_PREFIX: name,
			FRONTEND_MODE: frontend,
			AUTH_DEV_HEADERS: 'false',
			TENANCY_DRIVER: tenancy,
			TENANT_DEV_HEADERS: tenancy === 'rls' ? 'true' : 'false',
			SESSION_SECRET: 'dev-mfa-enrollment-secret-at-least-32-characters',
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			MAIL_DRIVER: 'log',
			KMS_ENCRYPTION_KEYRING: encryptionKeyring('a'.repeat(64)),
			FEATURE_MFA: 'true',
			FEATURE_API_TOKENS: 'true',
			FEATURE_REGISTRATION: 'true',
		});
		delete process.env.KMS_ENCRYPTION_KEY;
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

function recoveryCodes(html: string): string[] {
	const section = html.split('<h2>Recovery codes</h2>')[1];

	expect(section).toBeDefined();
	const codes = [...(section ?? '').matchAll(/<li><code>([^<]+)<\/code><\/li>/g)].map(
		(x) => x[1] ?? '',
	);

	expect(codes.length).toBeGreaterThan(1);

	return codes;
}

async function client(
	origin: string,
	email: string,
	password: string,
	proofs?: readonly string[],
	tenant?: number,
) {
	const workspace: Record<string, string> = tenant ? { 'x-tenant-id': String(tenant) } : {};

	let proofIndex = 0;

	let { cookie } = await jsonCsrfHeaders(origin);

	function csrfToken() {
		const token = csrfCookieValue(cookie);

		if (!token) {
			throw new Error('Missing CSRF cookie');
		}

		return token;
	}

	async function request(
		path: string,
		body?: object | URLSearchParams,
		options: { destination?: string; signal?: AbortSignal } = {},
	) {
		const form = body instanceof URLSearchParams;

		const response = await fetch(new URL(path, options.destination ?? origin), {
			method: body === undefined ? 'GET' : 'POST',
			redirect: 'manual',
			signal: options.signal,
			headers: {
				...workspace,
				origin,
				cookie,
				accept: form ? 'text/html' : 'application/json',
				'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
				'x-csrf-token': csrfToken(),
			},
			body: body === undefined ? undefined : form ? body : JSON.stringify(body),
		});

		cookie = mergeCookies(response, cookie);

		return response;
	}

	const session = await request('/api/v1/auth/login', {
		email,
		password,
		...(proofs ? { mfa_code: proofs[proofIndex++] } : {}),
	});

	expect(session.status).toBe(200);
	expect(await session.json()).toEqual({ ok: true });
	const response = await request('/api/v1/auth/tokens', {
		email,
		password,
		...(proofs ? { mfa_code: proofs[proofIndex++] } : {}),
	});

	expect(response.status).toBe(200);
	const token: unknown = await response.json();

	if (
		!token ||
		typeof token !== 'object' ||
		!('token' in token) ||
		typeof token.token !== 'string'
	) {
		throw new Error('Missing API token');
	}

	const bearers = [token.token];

	const statuses = () =>
		Promise.all([
			request('/api/user').then((r) => r.status),
			...bearers.map((bearer) =>
				fetch(`${origin}/api/user`, {
					headers: { ...workspace, authorization: `Bearer ${bearer}` },
				}).then((r) => r.status),
			),
		]);

	const confirm = () =>
		request('/confirm-password', new URLSearchParams({ password, _token: csrfToken() }));

	const setup = async () => {
		const page = await request('/account/mfa');

		expect(page.status).toBe(200);
		const html = await page.text();

		const secret = html.match(/Setup key: <code>([^<]+)<\/code>/)?.[1];

		const setupToken = html.match(/name="setupToken" value="([^"]+)"/)?.[1];

		if (!secret || !setupToken) {
			throw new Error('Missing MFA setup proposal');
		}

		return { secret, setupToken };
	};

	const submit = (
		{ secret, setupToken }: Awaited<ReturnType<typeof setup>>,
		options?: { destination?: string; signal?: AbortSignal },
	) =>
		request(
			'/account/mfa',
			new URLSearchParams({ setupToken, code: generateTotp(secret), _token: csrfToken() }),
			options,
		);

	return { request, statuses, confirm, setup, submit };
}

test.skipIf(!adminSource || !runtimeSource)(
	'generated enrollment without tenancy rolls back every write boundary and recovers an unreceived success without replaying secrets',
	async () =>
		withApp('none', async (app, admin) => {
			const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

			const { User } = await import(join(app, 'src/models/User.ts'));

			const emailColumns = await accountEmails(app);

			const { value: boot } = await bootOnFreePort(async (port) =>
				bootstrapApp({
					migrate: true,
					mode: 'http',
					server: { port, native: { hostname: '127.0.0.1' } },
				}),
			);

			const selectedUsers = (database: SelectedSession) =>
				database.model<FixtureUserRow, 'id', Model<FixtureUserRow, 'id'>>(User);

			const run = <T>(
				work: (database: SelectedSession, policy: ScopedPolicy) => T | Promise<T>,
			): Promise<T> =>
				boot.invoke(
					{ kind: 'command', actor: { kind: 'system', policy: 'fixture.mfa-enrollment' } },
					({ database, policy }: ExecutionPersistence) => work(database, policy),
				);

			const server = boot.server;

			if (!server) {
				throw new Error('Expected owned HTTP server');
			}

			const origin = `http://127.0.0.1:${server.port}`;

			let proxy: ReturnType<typeof Bun.serve> | undefined;

			let release = () => {};

			let attempt: Promise<Response> | undefined;

			let abort: AbortController | undefined;

			try {
				const password = 'Initial!Password123';

				const user = await run(async (database) =>
					selectedUsers(database).create(
						{ name: 'Fixture' },
						{
							...emailColumns('mfa@example.test'),
							password: await hashPassword(password),
							is_admin: false,
							email_verified_at: new Date().toISOString(),
						},
					),
				);

				const id = Number(user.get('id'));

				await run(async (database) =>
					selectedUsers(database).create(
						{ name: 'Neighbor' },
						{
							...emailColumns('neighbor@example.test'),
							password: await hashPassword(password),
							is_admin: false,
							email_verified_at: new Date().toISOString(),
						},
					),
				);

				const actor = await client(origin, 'mfa@example.test', password);

				const other = await client(origin, 'neighbor@example.test', password);

				expect((await actor.confirm()).status).toBe(302);
				const proposal = await actor.setup();

				const before = await run(async (database) => selectedUsers(database).findOrFail(id));

				// The runtime role is DML-only; the schema owner installs the injected failures.
				// A check violation (23514) is a classified constraint failure, answered with a 400.
				await admin.unsafe(
					"CREATE FUNCTION reject_enrollment() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected enrollment failure' USING ERRCODE = 'check_violation'; END $$",
				);

				for (const [table, operation, predicate] of [
					['users', 'UPDATE', `OLD.id=${id}`],
					['sessions', 'DELETE', `OLD.user_id=${id}`],
					['api_tokens', 'DELETE', `OLD.user_id=${id}`],
					['sessions', 'INSERT', `NEW.user_id=${id}`],
				]) {
					await admin.unsafe(
						`CREATE TRIGGER reject_enrollment BEFORE ${operation} ON ${table} FOR EACH ROW WHEN (${predicate}) EXECUTE FUNCTION reject_enrollment()`,
					);
					try {
						expect((await actor.submit(proposal)).status).toBe(400);
					} finally {
						await admin.unsafe(`DROP TRIGGER reject_enrollment ON ${table}`);
					}
					const row = await run(async (database) => selectedUsers(database).findOrFail(id));

					for (const key of [
						'mfa_enabled',
						'mfa_secret',
						'mfa_recovery_codes',
						'mfa_last_totp_step',
						'session_valid_after',
						'auth_version',
					]) {
						expect(row.get(key)).toEqual(before.get(key));
					}

					expect(await actor.statuses()).toEqual([200, 200]);
					expect(await other.statuses()).toEqual([200, 200]);
				}

				let ready = () => {};

				const observed = new Promise<void>((r) => (ready = r)),
					gate = new Promise<void>((r) => (release = r));

				let forwards = 0,
					status = 0,
					hasCodes = false;

				let undeliveredCodes: string[] = [];

				proxy = Bun.serve({
					hostname: '127.0.0.1',
					port: 0,
					async fetch(request) {
						forwards++;
						const forwarded = new Request(new URL('/account/mfa', origin).href, {
							method: request.method,
							headers: request.headers,
							body: request.body,
						});

						forwarded.headers.set('host', new URL(origin).host);
						const response = await fetch(forwarded, { redirect: 'manual' });

						status = response.status;
						const body = await response.text();

						hasCodes = body.includes('<h2>Recovery codes</h2>');
						undeliveredCodes = recoveryCodes(body);
						ready();
						await gate;

						return new Response(null, { status: 502 });
					},
				});
				abort = new AbortController();
				attempt = actor.submit(proposal, {
					destination: `http://127.0.0.1:${proxy.port}`,
					signal: abort.signal,
				});
				const outcome = attempt.then(
					() => 'unexpected-response',
					() => 'aborted',
				);

				let timeout: ReturnType<typeof setTimeout> | undefined;

				try {
					await Promise.race([
						observed,
						new Promise<never>((_resolve, reject) => {
							timeout = setTimeout(
								() => reject(new Error('Enrollment proxy did not observe backend completion')),
								7000,
							);
						}),
					]);
				} finally {
					clearTimeout(timeout);
				}
				expect(status).toBe(200);
				expect(hasCodes).toBe(true);
				const committed = await run(async (database) => selectedUsers(database).findOrFail(id));

				expect(
					revealMfaSecret(committed.get('mfa_secret'), createMfaSecretCodec(process.env)),
				).toBe(proposal.secret);
				abort.abort();
				expect(await outcome).toBe('aborted');
				release();
				expect(forwards).toBe(1);
				// Replay before a status request clears the revoked session cookie.
				const replay = await actor.submit(proposal);

				expect(replay.status).toBe(302);
				const location = replay.headers.get('location') ?? '';

				expect(new URL(location, origin).pathname).toBe('/login');
				expect((await actor.request(location)).status).toBe(200);
				expect(await actor.statuses()).toEqual([401, 401]);
				expect(await replay.text()).not.toContain('<h2>Recovery codes</h2>');
				expect(
					(await run(async (database) => selectedUsers(database).findOrFail(id))).get(
						'mfa_recovery_codes',
					),
				).toBe(committed.get('mfa_recovery_codes'));
				const fresh = await client(origin, 'mfa@example.test', password, undeliveredCodes);

				expect((await fresh.confirm()).status).toBe(302);
				const enrolledPage = await fresh.request('/account/mfa');

				expect(enrolledPage.status).toBe(200);
				const enrolledHtml = await enrolledPage.text();

				expect(enrolledHtml).toContain('<h2>Authenticator enabled</h2>');
				expect(enrolledHtml).not.toContain('name="setupToken"');
				expect(enrolledHtml).not.toContain('<h2>Recovery codes</h2>');

				const reenroll = await fresh.submit(proposal);

				expect(reenroll.status).toBe(302);
				expect(reenroll.headers.get('location')).toBe('/account/mfa');
				expect(await reenroll.text()).not.toContain('<h2>Recovery codes</h2>');
				const replacement = await fresh.request('/api/v1/auth/mfa/management', {
					action: 'regenerate',
					code: undeliveredCodes[2],
				});

				expect(replacement.status).toBe(200);
				const result = await replacement.json();

				if (
					!result ||
					typeof result !== 'object' ||
					!('recoveryCodes' in result) ||
					!Array.isArray(result.recoveryCodes) ||
					!result.recoveryCodes.every((code): code is string => typeof code === 'string')
				) {
					throw new Error('Missing replacement recovery codes');
				}

				const codes = result.recoveryCodes;

				expect(codes).toHaveLength(undeliveredCodes.length);

				const final = await run(async (database) => selectedUsers(database).findOrFail(id));

				expect(revealMfaSecret(final.get('mfa_secret'), createMfaSecretCodec(process.env))).toBe(
					proposal.secret,
				);
				expect(JSON.parse(final.get('mfa_recovery_codes'))).toEqual(
					codes.map((code) => hashRecoveryCode(code, resolveTokenPepper(process.env))),
				);
				expect(final.get('mfa_recovery_codes')).not.toBe(committed.get('mfa_recovery_codes'));
				expect(await fresh.statuses()).toEqual([401, 401]);
				expect(await other.statuses()).toEqual([200, 200]);
				const renewed = await client(origin, 'mfa@example.test', password, codes);

				expect((await renewed.confirm()).status).toBe(302);
				expect((await renewed.request('/account/mfa')).status).toBe(200);
				expect(await renewed.statuses()).toEqual([200, 200]);
			} finally {
				release();
				abort?.abort();
				await attempt?.catch(() => {});
				await proxy?.stop(true);
				await boot.context.dispose();
			}
		}),
	30000,
);

test.skipIf(!adminSource || !runtimeSource)(
	'generated Postgres RLS enrollment races disclose only the winning recovery page before and after MFA reset',
	async () =>
		withApp('rls', async (app, admin) => {
			const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

			const { User } = await import(join(app, 'src/models/User.ts'));

			const emailColumns = await accountEmails(app);

			const { value: boot } = await bootOnFreePort(async (port) =>
				bootstrapApp({
					migrate: true,
					mode: 'http',
					server: { port, native: { hostname: '127.0.0.1' } },
				}),
			);

			let command: BootstrappedApp | undefined;

			let invokeFixture = boot.invoke;

			const selectedUsers = (database: SelectedSession) =>
				database.model<FixtureUserRow, 'id', Model<FixtureUserRow, 'id'>>(User);

			const run = <T>(
				work: (database: SelectedSession, policy: ScopedPolicy) => T | Promise<T>,
			): Promise<T> =>
				invokeFixture(
					{ kind: 'command', actor: { kind: 'system', policy: 'fixture.mfa-enrollment' } },
					({ database, policy }: ExecutionPersistence) => work(database, policy),
				);

			const server = boot.server;

			if (!server) {
				throw new Error('Expected owned HTTP server');
			}

			const origin = `http://127.0.0.1:${server.port}`;

			let release = () => {};

			let held: Promise<unknown> | undefined;

			let attempts: Promise<Response[]> | undefined;

			try {
				expect(boot.operations).toBeUndefined();
				command = await bootstrapApp({ migrate: false, mode: 'command' });

				if (!command?.operations) {
					throw new Error('Missing fixture operations invocation.');
				}

				invokeFixture = command.operations;
				const [role] = await boot.invoke(
					{ kind: 'command', actor: { kind: 'system', policy: 'fixture.mfa-main-role' } },
					({ database }: ExecutionPersistence) =>
						database.execute<{ rolsuper: boolean; rolbypassrls: boolean }>({
							text: 'SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
							params: [],
						}),
				);

				if (!role) {
					throw new Error('Missing restricted fixture role');
				}

				expect(role.rolsuper).toBe(false);
				expect(role.rolbypassrls).toBe(false);
				await admin.unsafe(
					"INSERT INTO tenant (id,slug) VALUES (2,'race-initial'),(3,'neighbor'),(4,'race-replacement')",
				);
				const password = 'Initial!Password123';

				const neighbor = await run(async (database) =>
					selectedUsers(database).create(
						{ name: 'Neighbor' },
						{
							tenant_id: 3,
							...emailColumns('neighbor@example.test'),
							password: await hashPassword(password),
							is_admin: false,
							email_verified_at: new Date().toISOString(),
						},
					),
				);

				await admin.unsafe(
					"INSERT INTO workspace_memberships(tenant_id,user_id,role,status) VALUES(3,$1,'member','active')",
					[neighbor.get('id')],
				);

				// Development workspace selection supplies neither identity nor unscoped SQL access.
				expect(
					(
						await fetch(`${origin}/api/user?tenant_id=3&bypass_rls=true`, {
							headers: { 'x-tenant-id': '3' },
						})
					).status,
				).toBe(401);
				const denied = await boot.invoke(
					{ kind: 'command', actor: { kind: 'system', policy: 'fixture.no-url-tenant-grant' } },
					({ database }: ExecutionPersistence) =>
						database.execute({ text: 'SELECT id FROM users', params: [] }),
				);

				expect(denied).toEqual([]);
				expect(
					await admin.unsafe('SELECT id FROM users WHERE id=$1', [neighbor.get('id')]),
				).toHaveLength(1);
				const other = await client(origin, 'neighbor@example.test', password, undefined, 3);

				for (const replacement of [false, true]) {
					const email = `race-${replacement}@example.test`;

					const tenant = replacement ? 4 : 2;

					const user = await run(async (database) =>
						selectedUsers(database).create(
							{ name: 'Race' },
							{
								tenant_id: tenant,
								...emailColumns(email),
								password: await hashPassword(password),
								is_admin: false,
								email_verified_at: new Date().toISOString(),
							},
						),
					);

					const id = Number(user.get('id'));

					await admin.unsafe(
						"INSERT INTO workspace_memberships(tenant_id,user_id,role,status) VALUES($1,$2,'member','active')",
						[tenant, id],
					);

					if (replacement) {
						const initial = await client(origin, email, password, undefined, tenant);

						expect((await initial.confirm()).status).toBe(302);
						const previousProposal = await initial.setup();

						const enrolled = await initial.submit(previousProposal);

						expect(enrolled.status).toBe(200);
						const codes = recoveryCodes(await enrolled.text());

						expect(await initial.statuses()).toEqual([200, 401]);
						expect((await initial.confirm()).status).toBe(302);
						const disabled = await initial.request('/api/v1/auth/mfa/management', {
							action: 'disable',
							code: codes[0],
						});

						expect(disabled.status).toBe(200);
						expect(await disabled.json()).toEqual({ recoveryCodes: [] });
						expect(await initial.statuses()).toEqual([401, 401]);
					}

					const actors = await Promise.all([
						client(origin, email, password, undefined, tenant),
						client(origin, email, password, undefined, tenant),
					]);

					for (const actor of actors) {
						expect((await actor.confirm()).status).toBe(302);
					}

					const proposals = await Promise.all(actors.map((a) => a.setup()));

					expect(proposals[0]?.secret).not.toBe(proposals[1]?.secret);
					let ready = () => {};

					let acquisitionFailed = (_error: unknown) => {};

					const acquired = new Promise<void>((resolve, reject) => {
							ready = resolve;
							acquisitionFailed = reject;
						}),
						gate = new Promise<void>((r) => (release = r));

					held = admin.begin(async (tx) => {
						await tx.unsafe('LOCK TABLE users IN EXCLUSIVE MODE');
						ready();
						await gate;
					});
					void held.catch(acquisitionFailed);
					await acquired;
					attempts = Promise.all(
						actors.map((actor, index) => {
							const proposal = proposals[index];

							if (!proposal) {
								throw new Error('Missing concurrent setup proposal');
							}

							return actor.submit(proposal);
						}),
					);
					let waiting = 0;

					const deadline = Date.now() + 7000;

					do {
						const [row] = await admin.unsafe(
							"SELECT COUNT(*)::int AS waiting FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%users%FOR UPDATE%'",
						);

						waiting = row.waiting;

						if (waiting === 2) {
							break;
						}

						await Bun.sleep(20);
					} while (Date.now() < deadline);

					expect(waiting).toBe(2);
					release();
					await held;
					const responses = await attempts;

					const bodies = await Promise.all(responses.map((r) => r.text()));

					expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
					const winner = responses.findIndex((r) => r.status === 200);

					expect(bodies[1 - winner]).not.toContain('<h2>Recovery codes</h2>');
					const winningBody = bodies[winner],
						winningSecret = proposals[winner]?.secret;

					if (!winningBody || !winningSecret) {
						throw new Error('Missing winning setup response');
					}

					const codes = recoveryCodes(winningBody);

					const row = await run((database) => selectedUsers(database).findOrFail(id));

					expect(row.get('tenant_id')).toBe(replacement ? 4 : 2);
					expect(revealMfaSecret(row.get('mfa_secret'), createMfaSecretCodec(process.env))).toBe(
						winningSecret,
					);
					expect(JSON.parse(row.get('mfa_recovery_codes'))).toEqual(
						codes.map((code) => hashRecoveryCode(code, resolveTokenPepper(process.env))),
					);
					expect(await actors[winner]?.statuses()).toEqual([200, 401]);
					expect(await actors[1 - winner]?.statuses()).toEqual([401, 401]);

					expect(await other.statuses()).toEqual([200, 200]);
					const login = await client(origin, email, password, codes, tenant);

					expect(await login.statuses()).toEqual([200, 200]);
				}
			} finally {
				release();
				await held?.catch(() => {});
				await attempts?.catch(() => {});
				await command?.context.dispose();
				await boot.context.dispose();
			}
		}),
	30000,
);

test.skipIf(!adminSource || !runtimeSource)(
	'generated workspace grants follow live membership, assurance and explicit token scope',
	async () =>
		withApp('rls', async (app, db) => {
			const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

			const { value: boot, origin } = await bootOnFreePort(async (port) =>
				bootstrapApp({
					migrate: true,
					mode: 'http',
					server: { port, native: { hostname: '127.0.0.1' } },
				}),
			);

			try {
				const email = 'lead@example.test';

				const stored = (await accountEmails(app))(email);

				const password = 'Initial!Password123';

				await db.unsafe("INSERT INTO tenant(id,slug) VALUES(2,'other')");
				await db.unsafe(
					"INSERT INTO users(name,email,email_lookup,password,is_admin,email_verified_at,tenant_id) VALUES('Lead',$1,$2,$3,true,now(),1)",
					[stored.email, stored.email_lookup, await hashPassword(password)],
				);
				await db.unsafe(
					"INSERT INTO workspace_memberships(tenant_id,user_id,role,status) VALUES (1,1,'owner','active'),(2,1,'member','active')",
				);
				const initial = await client(origin, email, password, undefined, 1);

				const grants = async (r: Response) => {
					expect(r.status).toBe(200);
					const body = await r.json();

					if (
						!body ||
						typeof body !== 'object' ||
						!('abilities' in body) ||
						!Array.isArray(body.abilities)
					) {
						throw new Error('Missing established grants');
					}

					return body.abilities;
				};

				const unassured = await initial.request('/api/user');

				expect(unassured.status).toBe(200);
				const unassuredAccount = await unassured.json();

				expect(unassuredAccount).toMatchObject({
					platformRole: 'member',
					abilities: expect.not.arrayContaining(['workspace:manage']),
					workspace: { id: 1, role: 'owner', effectiveRole: 'member' },
				});
				expect((await initial.confirm()).status).toBe(302);
				const enabled = await initial.submit(await initial.setup());

				expect(enabled.status).toBe(200);
				const codes = recoveryCodes(await enabled.text());

				const csrf = await jsonCsrfHeaders(origin);

				const issue = async (tenant: number, index: number, abilities: string[]) =>
					fetch(`${origin}/api/v1/auth/tokens`, {
						method: 'POST',
						headers: { ...csrf.headers, 'x-tenant-id': String(tenant) },
						body: JSON.stringify({ email, password, mfa_code: codes[index], abilities }),
					});

				const session = await fetch(`${origin}/api/v1/auth/login`, {
					method: 'POST',
					headers: { ...csrf.headers, 'x-tenant-id': '1' },
					body: JSON.stringify({ email, password, mfa_code: codes[0] }),
				});

				expect(session.status).toBe(200);
				const cookie = mergeCookies(session, csrf.cookie);

				const visit = (tenant: number, token?: string) =>
					fetch(`${origin}/api/user`, {
						headers: {
							'x-tenant-id': String(tenant),
							...(token ? { authorization: `Bearer ${token}` } : { cookie }),
						},
					});

				const manage = (tenant: number, token?: string) =>
					fetch(`${origin}/api/v1/workspace/memberships`, {
						method: 'POST',
						headers: {
							'content-type': 'application/json',
							'x-tenant-id': String(tenant),
							...(token
								? { authorization: `Bearer ${token}` }
								: { origin, cookie, 'x-csrf-token': csrfCookieValue(cookie) ?? '' }),
						},
						body: JSON.stringify({ action: 'remove', userId: 100 }),
					});

				expect(await grants(await visit(1))).toContain('workspace:manage');
				expect(await (await visit(1)).json()).toMatchObject({
					platformRole: 'admin',
					workspace: { id: 1, role: 'owner', effectiveRole: 'owner' },
				});
				expect(await grants(await visit(2))).not.toContain('workspace:manage');
				expect((await issue(2, 1, ['workspace:manage'])).status).toBe(422);
				expect((await issue(1, 2, ['audit:export'])).status).toBe(422);
				const minted = await issue(1, 3, ['workspace:manage']);

				expect(minted.status).toBe(200);
				const issued = await minted.json();

				if (
					!issued ||
					typeof issued !== 'object' ||
					!('token' in issued) ||
					typeof issued.token !== 'string'
				) {
					throw new Error('Missing credential');
				}

				const { token } = issued;

				expect(token).toBeString();
				expect(await grants(await visit(1, token))).toEqual(['workspace:manage']);
				expect((await manage(1, token)).status).toBe(404);
				expect((await manage(2, token)).status).toBe(403);
				await db.unsafe('UPDATE users SET is_admin=false');
				await db.unsafe("UPDATE workspace_memberships SET role='admin' WHERE tenant_id=1");
				expect(await grants(await visit(1, token))).toEqual(['workspace:manage']);
				expect((await issue(1, 4, ['workspace:manage'])).status).toBe(200);
				await db.unsafe('UPDATE users SET email_verified_at=NULL');
				expect(await grants(await visit(1, token))).toEqual([]);
				await db.unsafe('UPDATE users SET email_verified_at=now()');
				await db.unsafe("UPDATE workspace_memberships SET role='member' WHERE tenant_id=1");
				expect(await grants(await visit(1, token))).toEqual([]);
				expect((await manage(1, token)).status).toBe(403);
				await db.unsafe("UPDATE workspace_memberships SET status='suspended' WHERE tenant_id=1");
				expect((await manage(1, token)).status).toBe(403);
				expect((await issue(1, 5, ['profile:read'])).status).toBe(403);
				await db.unsafe('DELETE FROM workspace_memberships WHERE tenant_id=1');
				expect((await visit(1, token)).status).toBe(401);
				expect((await manage(1)).status).toBe(403);
				const account = await visit(1);

				expect(account.status).toBe(200);
				expect(await account.json()).toMatchObject({
					platformRole: 'member',
					abilities: [],
					workspace: { id: 1, role: null, effectiveRole: null },
				});
				expect((await visit(2)).status).toBe(200);
			} finally {
				await boot.context.dispose();
			}
		}),
	30000,
);

test.skipIf(!adminSource || !runtimeSource)(
	'generated workspace jobs and commands reauthorize at execution with the signed identity',
	async () =>
		withApp('rls', async (app, db) => {
			const file = join(app, 'src/bootstrap/createApp.ts');

			const source = await readFile(file, 'utf8');

			await writeFile(
				file,
				`import {createQueueHandoff} from "@getstrata/core/queue/createAppQueue";
 export const handoff=createQueueHandoff({key:crypto.getRandomValues(new Uint8Array(32)),audience:"workspace-jobs"});
 ` +
					source.replace(
						'  ...config,',
						'  ...config, queueIdentity:{handoff,systemJobs:["maintenance"]},',
					),
			);
			const { bootstrapApp, handoff } = await import(file);

			const emailColumns = await accountEmails(app);

			const boot: BootstrappedApp = await bootstrapApp({ mode: 'command', migrate: true });

			try {
				await db.unsafe("INSERT INTO tenant(id,slug) VALUES(2,'other')");
				const lead = emailColumns('lead@example.test');

				await db.unsafe(
					"INSERT INTO users(name,email,email_lookup,password,is_admin,email_verified_at,tenant_id,mfa_enabled) VALUES('Lead',$1,$2,'unused',false,now(),1,true)",
					[lead.email, lead.email_lookup],
				);
				await db.unsafe("INSERT INTO workspace_memberships VALUES (2,1,'admin','active')");
				const policy = createWorkspacePolicy([], {
					owner: ['workspace:manage'],
					admin: ['workspace:manage'],
					member: [],
				});

				const requirement = { role: 'admin' as const, ability: 'workspace:manage' };

				const claims = {
					id: 1,
					authVersion: 0,
					abilities: ['workspace:manage'],
					role: 'owner',
					mfaEnabled: true,
				};

				const actor = { kind: 'principal' as const, claims };

				const tenant = { id: 2 };

				const effects: number[] = [];

				const results: string[] = [];

				class Manage extends Job {
					override async handle(_payload: object, ctx?: JobContext) {
						if (!ctx) {
							throw new Error('Missing context');
						}

						try {
							await runWorkspaceAction(ctx, policy, requirement, async (tx, user) => {
								const [row] = await tx.execute<{ id: number }>({
									text: 'SELECT app_current_tenant_id() AS id',
									params: [],
								});

								expect(user.id).toBe(1);

								if (!row) {
									throw new Error('Tenant query returned no result');
								}

								effects.push(row.id);
							});
							results.push('allowed');
						} catch (error) {
							results.push(error instanceof Error ? error.message : String(error));
						}
					}
				}

				boot.registry.register('manage', () => new Manage());
				const job = boot.registry.track('manage', new Manage());

				// Pause between signing and execution without retaining a producer transaction.
				const run = async (sql: string) => {
					const dispatcher = createIdentityQueue(
						{
							async dispatch(task, payload, options) {
								await db.unsafe(sql);
								await boot.queue.dispatch(task, payload, options);
							},
						},
						boot.registry,
						handoff,
						{ actor, tenant },
					);

					await dispatcher.dispatch(job, { id: 2, role: 'owner', tenantId: 1, mfaEnabled: true });

					return results.pop();
				};

				const change = (value: string) =>
					'UPDATE workspace_memberships SET ' + value + ' WHERE tenant_id=2';

				expect(await run(change("role='member'"))).toBe('Active workspace role required.');
				expect(await run(change("role='admin'"))).toBe('allowed');
				expect(await run(change("status='suspended'"))).toBe('Active workspace role required.');
				await db.unsafe(change("status='active'"));
				expect(await run('UPDATE users SET mfa_enabled=false')).toBe(
					'Active workspace role required.',
				);
				expect(await run('UPDATE users SET is_active=false')).toBe(
					'Account no longer authorizes this action.',
				);
				await db.unsafe('UPDATE users SET is_active=true,mfa_enabled=true');
				const command = (input: ExecutionActor, ability = 'workspace:manage') =>
					boot.invoke({ kind: 'command', actor: input, tenant }, (ports) =>
						runWorkspaceAction(
							{ ...ports, actor: input, tenant },
							policy,
							{ ...requirement, ability },
							async (tx, user) =>
								changeWorkspaceMember(tx, user, {
									action: 'invite',
									emailLookup: guest.email_lookup,
									storedEmail: guest.email_lookup,
									role: 'member',
								}),
						),
					);

				const guest = emailColumns('guest@example.test');

				await db.unsafe(
					"INSERT INTO users(name,email,email_lookup,password,is_admin,tenant_id) VALUES('Guest',$1,$2,'unused',false,1)",
					[guest.email, guest.email_lookup],
				);
				expect(await command(actor)).toBe(true);
				await expect(command({ kind: 'system', policy: 'maintenance' })).rejects.toThrow(
					'Workspace principal required',
				);
				await expect(command(actor, 'billing')).rejects.toThrow('Dispatch did not authorize');
				await expect(
					command({ kind: 'principal', claims: { ...claims, abilities: ['billing'] } }, 'billing'),
				).rejects.toThrow('Workspace ability required');
				await db.unsafe(
					`INSERT INTO api_tokens(tenant_id,user_id,name,token_hash,abilities,expires_at) VALUES(2,1,'work','digest','["workspace:manage"]',now()+interval '1 hour')`,
				);
				const scoped = { kind: 'principal' as const, claims: { ...claims, tokenId: 1 } };

				// Recorded again, but the address was already mailed within the window.
				expect(await command(scoped)).toBe(false);
				await db.unsafe('DELETE FROM api_tokens');
				await expect(command(scoped)).rejects.toThrow('Token no longer authorizes');
				expect(await run('DELETE FROM workspace_memberships WHERE tenant_id=2 AND user_id=1')).toBe(
					'Active workspace role required.',
				);
				expect(effects).toEqual([2]);
			} finally {
				await boot.context.dispose();
			}
		}),
	30000,
);

test.skipIf(!adminSource || !runtimeSource)(
	'generated RLS invitations reveal no account and admit only the invited email',
	async () =>
		withApp('rls', async (app, db) => {
			const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

			const emailColumns = await accountEmails(app);

			const { value: boot } = await bootOnFreePort(async (port) =>
				bootstrapApp({
					migrate: true,
					mode: 'http',
					server: { port, native: { hostname: '127.0.0.1' } },
				}),
			);

			const sent: MailMessage[] = [];

			let outage = false;

			// The application's own copy of the framework owns the token.
			const { CORE_MAIL_TOKEN } = await import(
				Bun.resolveSync('@getstrata/core/contracts/serviceTokens', app)
			);

			const delivery = spyOn<{ send(message: MailMessage): Promise<void> }, 'send'>(
				boot.context.container.resolve(CORE_MAIL_TOKEN),
				'send',
			);

			delivery.mockImplementation(async (message: MailMessage) => {
				if (outage) {
					throw new Error('relay unavailable');
				}

				sent.push(message);
			});

			try {
				const origin = `http://127.0.0.1:${boot.server?.port}`;

				const password = 'InviteFixture!42';

				const hashed = await hashPassword(password);

				await db.unsafe("INSERT INTO tenant(id,slug) VALUES(2,'other')");
				const account = async (name: string, home = 1, verified = true) => {
					const columns = emailColumns(`${name}@example.test`);

					const [row] = await db.unsafe(
						'INSERT INTO users(name,email,email_lookup,password,is_admin,email_verified_at,tenant_id) VALUES($1,$2,$3,$4,false,CASE WHEN $5 THEN now() END,$6) RETURNING id',
						[name, columns.email, columns.email_lookup, hashed, verified, home],
					);

					return Number(row.id);
				};

				const visitor = async (name: string) => {
					let { cookie, headers } = await jsonCsrfHeaders(origin);

					const post = async (path: string, body: object) => {
						const response = await fetch(`${origin}${path}`, {
							method: 'POST',
							headers: { ...headers, cookie, 'x-tenant-id': '1' },
							body: JSON.stringify(body),
						});

						cookie = mergeCookies(response, cookie);

						return { status: response.status, body: await response.json() };
					};

					expect(
						(await post('/api/v1/auth/login', { email: `${name}@example.test`, password })).status,
					).toBe(200);
					({ cookie, headers } = await jsonCsrfHeaders(origin, cookie));

					return {
						list: async () => {
							const response = await fetch(`${origin}/api/v1/workspace/invitations`, {
								headers: { cookie, 'x-tenant-id': '1' },
							});

							const body = (await response.json()) as {
								invitations: {
									id: string;
									email: string | null;
									role: string;
									invitedAt: string;
									expiresAt: string;
								}[];
							};

							return { status: response.status, body };
						},
						accept: () => post('/api/v1/auth/workspace-invitation', {}),
						command: (body: object) => post('/api/v1/workspace/memberships', body),
					};
				};

				const joined = async (name: string, role: string, assured: boolean) => {
					const id = await account(name);

					await db.unsafe("INSERT INTO workspace_memberships VALUES (1,$1,$2,'active')", [
						id,
						role,
					]);
					const session = await visitor(name);

					await db.unsafe('UPDATE users SET mfa_enabled=$1 WHERE id=$2', [assured, id]);

					return { id, ...session };
				};

				const owner = await joined('owner', 'owner', true);

				const admin = await joined('admin', 'admin', true);

				const lax = await joined('lax', 'admin', false);

				const member = await joined('member', 'member', true);

				const invitations = async () =>
					Number((await db.unsafe('SELECT count(*) AS total FROM workspace_invitations'))[0].total);

				const memberships = (id: number) =>
					db.unsafe('SELECT tenant_id, role, status FROM workspace_memberships WHERE user_id=$1', [
						id,
					]);

				const invite = (name: string, role?: string) => ({
					action: 'invite',
					email: ` ${name.toUpperCase()}@Example.test `,
					...(role ? { role } : {}),
				});

				for (const refused of [member, lax]) {
					expect((await refused.command(invite('known'))).status).toBe(403);
				}

				expect((await admin.command(invite('known', 'admin'))).status).toBe(403);
				expect(await invitations()).toBe(0);

				const knownId = await account('known');

				const awayId = await account('away', 2);

				const unknown = await owner.command(invite('late'));

				const known = await owner.command(invite('known'));

				expect(known).toEqual({ status: 202, body: { ok: true } });
				expect(unknown).toEqual(known);
				expect(await owner.command(invite('known'))).toEqual(known);
				expect(await owner.command(invite('away', 'admin'))).toEqual(known);
				expect(await invitations()).toBe(3);

				// Every new address is mailed, with or without an account, and only once.
				expect(sent.map((message) => message.to)).toEqual([
					'late@example.test',
					'known@example.test',
					'away@example.test',
				]);
				expect(sent[0]?.body).toContain('the workspace "');
				expect(sent[0]?.body).toContain('Sign in or register with this address');

				const listed = await admin.list();

				expect(listed.status).toBe(200);
				expect(listed.body.invitations.map((row) => [row.email, row.role])).toEqual([
					['late@example.test', 'member'],
					['known@example.test', 'member'],
					['away@example.test', 'admin'],
				]);

				const first = listed.body.invitations[0];

				if (!first) {
					throw new Error('Expected a listed invitation.');
				}

				expect(Date.parse(first.expiresAt) - Date.parse(first.invitedAt)).toBeWithin(
					7 * 86_400_000 - 1000,
					7 * 86_400_000 + 1000,
				);
				expect((await member.list()).status).toBe(403);

				// The stored address is encrypted like the account emails.
				const stored = await db.unsafe('SELECT email FROM workspace_invitations');

				expect(stored.map((row: { email: string }) => row.email.startsWith('enc:'))).toEqual([
					true,
					true,
					true,
				]);

				// An administrator cannot replace, and so cannot then revoke, an owner's admin grant.
				expect((await admin.command(invite('away'))).status).toBe(403);
				expect((await admin.command({ action: 'revoke', email: 'away@example.test' })).status).toBe(
					404,
				);
				expect(
					await db.unsafe(
						"SELECT count(*)::int AS n FROM workspace_invitations WHERE role='admin'",
					),
				).toEqual([{ n: 1 }]);

				const none = { status: 404, body: { error: 'No pending workspace invitation.' } };

				await account('stranger');
				expect(await (await visitor('stranger')).accept()).toEqual(none);

				const invitee = await visitor('known');

				expect((await invitee.accept()).status).toBe(200);
				expect(await memberships(knownId)).toEqual([
					{ tenant_id: 1, role: 'member', status: 'active' },
				]);
				expect(await invitee.accept()).toEqual(none);
				expect((await (await visitor('away')).accept()).status).toBe(200);
				expect(await memberships(awayId)).toEqual([
					{ tenant_id: 1, role: 'admin', status: 'active' },
				]);

				// An account registered after its invitation can accept it too.
				await account('late');
				expect((await (await visitor('late')).accept()).status).toBe(200);
				expect(await invitations()).toBe(0);

				const revokedId = await account('revoked');

				await owner.command(invite('revoked'));
				const revoke = { action: 'revoke', email: 'revoked@example.test' };

				expect((await member.command(revoke)).status).toBe(403);
				expect((await admin.command(revoke)).status).toBe(200);
				expect((await admin.command(revoke)).status).toBe(404);
				expect(await (await visitor('revoked')).accept()).toEqual(none);
				expect(await memberships(revokedId)).toEqual([]);

				// Revoking and inviting again within the window sends nothing more.
				const mailed = () => sent.filter((message) => message.to === 'revoked@example.test').length;

				await owner.command(invite('revoked'));
				expect(mailed()).toBe(1);
				await db.unsafe(
					"UPDATE workspace_invitation_mail SET sent_at = now() - interval '2 hours'",
				);
				await owner.command(invite('revoked'));
				expect(mailed()).toBe(2);

				// A failed delivery leaves the invitation in place and the answer unchanged.
				outage = true;
				expect(await owner.command(invite('unreached'))).toEqual(known);
				outage = false;
				expect((await owner.list()).body.invitations.map((row) => row.email)).toContain(
					'unreached@example.test',
				);

				// The address was not mailed, so it can be invited again after five minutes.
				const unreached = () =>
					sent.filter((message) => message.to === 'unreached@example.test').length;

				const age = (seconds: number) =>
					db.unsafe(
						'UPDATE workspace_invitation_mail SET sent_at = sent_at - make_interval(secs => $1)',
						[seconds],
					);

				expect(await owner.command(invite('unreached'))).toEqual(known);
				expect(unreached()).toBe(0);
				await age(240);
				expect(await owner.command(invite('unreached'))).toEqual(known);
				expect(unreached()).toBe(0);
				await age(60);
				expect(await owner.command(invite('unreached'))).toEqual(known);
				expect(unreached()).toBe(1);

				// Addresses the relay refuses still count toward the workspace's limit.
				const before = await invitations();

				await db.unsafe('DELETE FROM workspace_invitation_mail');
				outage = true;

				for (let refused = 0; refused < 50; refused++) {
					expect(await owner.command(invite(`refused-${refused}`))).toEqual(known);
				}

				expect((await owner.command(invite('refused-50'))).status).toBe(429);
				outage = false;
				expect(await invitations()).toBe(before + 50);
				await db.unsafe(
					'DELETE FROM workspace_invitations WHERE email_lookup NOT IN (SELECT email_lookup FROM workspace_invitations ORDER BY created_at LIMIT $1)',
					[before],
				);
				await db.unsafe('DELETE FROM workspace_invitation_mail');

				// An expired invitation admits no one and is removed by the next operation.
				const staleId = await account('stale');

				await owner.command(invite('stale'));
				const stale = await visitor('stale');

				await db.unsafe(
					"UPDATE workspace_invitations SET expires_at = now() - interval '1 second'",
				);
				expect(await stale.accept()).toEqual(none);
				expect(await memberships(staleId)).toEqual([]);
				expect((await owner.list()).body).toEqual({ invitations: [] });
				expect(await invitations()).toBe(0);

				// One workspace mails a bounded number of addresses in a window.
				await db.unsafe(`INSERT INTO workspace_invitation_mail
					SELECT 1, 'filler-' || n, now() FROM generate_series(1, 50) n
					ON CONFLICT DO NOTHING`);
				expect((await owner.command(invite('one-too-many'))).status).toBe(429);
				expect(await invitations()).toBe(0);
				expect(await owner.command(invite('stale'))).toEqual(known);
				await db.unsafe('DELETE FROM workspace_invitation_mail');

				// A row whose address no configured key reads does not fail the list.
				await owner.command(invite('unreadable'));
				await db.unsafe(
					"UPDATE workspace_invitations SET email = 'enc:v2:retired:AAAA' WHERE created_at = (SELECT max(created_at) FROM workspace_invitations)",
				);

				const readable = await owner.list();

				expect(readable.status).toBe(200);
				expect(readable.body.invitations.map((row) => row.email)).toEqual([
					'stale@example.test',
					null,
				]);
				expect(await invitations()).toBe(2);

				// Its id revokes it, within its own workspace only.
				const unreadableId = readable.body.invitations[1]?.id ?? '';

				const elsewhere = await db.unsafe(
					`INSERT INTO workspace_invitations (tenant_id, email_lookup, email, role, created_at, expires_at)
					VALUES (2, 'elsewhere', 'enc:v2:retired:AAAA', 'member', now(), now() + interval '1 day')
					RETURNING id`,
				);

				const revokeById = (invitationId: string) => ({ action: 'revoke', invitationId });

				expect((await owner.command(revokeById(String(elsewhere[0]?.id)))).status).toBe(404);
				expect(await invitations()).toBe(3);
				expect((await owner.command(revokeById(unreadableId))).status).toBe(200);
				expect(await invitations()).toBe(2);
				await db.unsafe('DELETE FROM workspace_invitations WHERE tenant_id = 2');
				await db.unsafe('DELETE FROM workspace_invitation_mail');

				// Listing removes the claims whose window has passed, without another invitation.
				const claims = async () =>
					Number(
						(await db.unsafe('SELECT count(*) AS total FROM workspace_invitation_mail'))[0].total,
					);

				await owner.command(invite('lapsing'));
				expect(await claims()).toBe(1);
				await db.unsafe(
					"UPDATE workspace_invitation_mail SET sent_at = now() - interval '2 hours'",
				);
				expect((await owner.list()).status).toBe(200);
				expect(await claims()).toBe(0);

				// Removing a member voids an invitation recorded while they still belonged.
				await owner.command(invite('known'));
				expect((await owner.command({ action: 'remove', userId: knownId })).status).toBe(200);
				expect(await invitee.accept()).toEqual(none);
				await owner.command(invite('known'));
				expect((await invitee.accept()).status).toBe(200);

				await owner.command({ action: 'suspend', userId: knownId });
				await owner.command(invite('known'));
				expect(await invitee.accept()).toEqual(none);
				expect(await memberships(knownId)).toEqual([
					{ tenant_id: 1, role: 'member', status: 'suspended' },
				]);

				// The invitation names an address: another address no longer matches.
				const movedId = await account('moved');

				await owner.command(invite('moved'));
				const moved = emailColumns('elsewhere@example.test');

				await db.unsafe('UPDATE users SET email=$1, email_lookup=$2 WHERE id=$3', [
					moved.email,
					moved.email_lookup,
					movedId,
				]);
				expect(await (await visitor('elsewhere')).accept()).toEqual(none);

				await account('unverified', 1, false);
				await owner.command(invite('unverified'));
				expect((await (await visitor('unverified')).accept()).status).toBe(403);
			} finally {
				await boot.context.dispose();
			}
		}),
	60000,
);

for (const frontend of ['react', 'api'] as const) {
	test.skipIf(!adminSource || !runtimeSource)(
		`generated ${frontend} MFA setup asks for confirmation and keeps one secret`,
		async () =>
			withApp(
				'none',
				async (app, db) => {
					Object.assign(process.env, {
						FEATURE_OAUTH: 'true',
						GITHUB_CLIENT_ID: 'fixture-client',
						GITHUB_CLIENT_SECRET: 'fixture-client-secret',
					});
					const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

					const emailColumns = await accountEmails(app);

					const { value: boot } = await bootOnFreePort(async (port) =>
						bootstrapApp({
							migrate: true,
							mode: 'http',
							server: { port, native: { hostname: '127.0.0.1' } },
						}),
					);

					try {
						const origin = `http://127.0.0.1:${boot.server?.port}`;

						const password = 'SetupFixture!42';

						const columns = emailColumns('setup@example.test');

						await db.unsafe(
							'INSERT INTO users(name,email,email_lookup,password,is_admin,email_verified_at) VALUES($1,$2,$3,$4,false,now())',
							['Setup', columns.email, columns.email_lookup, await hashPassword(password)],
						);
						let cookie = '';

						let token = '';

						let confirmation = '';

						const send = async (path: string, body?: object | URLSearchParams) => {
							const form = body instanceof URLSearchParams;

							const csrf = csrfCookieValue(cookie);

							const response = await fetch(`${origin}${path}`, {
								method: body === undefined ? 'GET' : 'POST',
								redirect: 'manual',
								headers: {
									origin,
									cookie,
									accept: form ? 'text/html' : 'application/json',
									...(body && !form ? { 'content-type': 'application/json' } : {}),
									...(csrf ? { 'x-csrf-token': csrf } : {}),
									...(token ? { authorization: `Bearer ${token}` } : {}),
									...(confirmation ? { 'x-password-confirmation': confirmation } : {}),
								},
								body: form ? body : body && JSON.stringify(body),
							});

							// A token client keeps no cookies.
							if (!token) {
								cookie = mergeCookies(response, cookie);
							}

							return response;
						};

						const credentials = { email: 'setup@example.test', password };

						if (frontend === 'react') {
							({ cookie } = await jsonCsrfHeaders(origin));
							expect((await send('/api/v1/auth/login', credentials)).status).toBe(200);
						} else {
							// A bearer-only app signs in at the login path.
							const response = await send('/api/v1/auth/login', credentials);

							expect(response.status).toBe(200);
							const issued = (await response.json()) as { token: string };

							token = issued.token;
						}

						const api = async () => {
							const response = await send('/api/v1/auth/mfa');

							expect(response.status).toBe(200);

							return ((await response.json()) as { secret: string }).secret;
						};

						expect((await send('/api/v1/auth/mfa')).status).toBe(423);
						const confirmed = await send('/api/v1/auth/confirm-password', { password });

						expect(confirmed.status).toBe(200);

						if (frontend === 'api') {
							confirmation = ((await confirmed.json()) as { confirmation: string }).confirmation;
							expect(await api()).toBeTruthy();

							return;
						}

						const offered = await api();

						expect(await api()).toBe(offered);

						const scanned = async (response: Response) => {
							const html = await response.text();

							return {
								html,
								secret: html.match(/Setup key: <code>([^<]+)<\/code>/)?.[1] ?? '',
								setupToken: html.match(/name="setupToken" value="([^"]+)"/)?.[1] ?? '',
							};
						};

						const shown = await scanned(await send('/account/mfa'));

						expect(shown.secret).toBe(offered);

						const mistype = () =>
							send(
								'/account/mfa',
								new URLSearchParams({
									setupToken: shown.setupToken,
									code: 'abcdef',
									_token: csrfCookieValue(cookie) ?? '',
								}),
							);

						const wrong = await mistype();

						expect(wrong.status).toBe(422);
						const retried = await scanned(wrong);

						expect(retried.secret).toBe(offered);
						expect(retried.html).toContain('Check the current code and try again.');

						try {
							setSystemTime(new Date(Date.now() + 11 * 60_000));
							const late = await mistype();

							expect(late.status).toBe(422);
							const renewed = await scanned(late);

							expect(renewed.secret).not.toBe(offered);
							expect(renewed.html).toContain('This setup expired. Scan the new code below');
						} finally {
							setSystemTime();
						}

						await db.unsafe("UPDATE users SET password=''");
						const provider = await (await send('/confirm-password')).text();

						expect(provider).toContain('This account has no password.');
						expect(provider).not.toContain('type="password"');
						expect(provider).toContain('href="/auth/github"');

						// Without a confirmation, signing in with the provider again is what confirms,
						// also while still signed in.
						cookie = cookie
							.split('; ')
							.filter((pair) => !pair.split('=')[0]?.includes('password_confirmed'))
							.join('; ');
						expect((await send('/account/mfa')).status).toBe(423);
						const { GitHubOAuthProvider } = await import(
							Bun.resolveSync('@getstrata/core/auth/oauth/providers', app)
						);

						const exchange = spyOn<
							{ exchangeCode(): Promise<Record<string, string>> },
							'exchangeCode'
						>(GitHubOAuthProvider.prototype, 'exchangeCode').mockResolvedValue({
							provider: 'github',
							providerUserId: '1',
							email: credentials.email,
							name: 'Setup',
						});

						try {
							const started = await send('/auth/github');

							expect(started.status).toBe(302);
							const state = new URL(started.headers.get('location') ?? '').searchParams.get(
								'state',
							);

							expect((await send(`/auth/github/callback?code=ok&state=${state}`)).status).toBe(302);
						} finally {
							exchange.mockRestore();
						}

						expect((await send('/account/mfa')).status).toBe(200);
					} finally {
						await boot.context.dispose();
					}
				},
				frontend,
				// Single sign-on is what creates accounts without a password.
				frontend === 'react' ? ['--oauth-github'] : [],
			),
		60000,
	);
}
