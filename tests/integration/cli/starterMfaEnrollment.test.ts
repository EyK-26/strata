import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BootstrappedApp } from '@getstrata/bootstrap/application';
import { hashPassword } from '@getstrata/core/auth/password';
import { resolveTokenPepper } from '@getstrata/core/auth/tokenHash';
import type {
	ExecutionPersistence,
	ScopedPolicy,
	SelectedSession,
} from '@getstrata/core/contracts/persistence';
import { createMfaSecretCodec, revealMfaSecret } from '@getstrata/core/crypto/mfaSecret';
import type { Model } from '@getstrata/core/database/model';
import { hashRecoveryCode } from '@getstrata/core/security/recoveryCodes';
import { generateTotp } from '@getstrata/core/security/totp';
import { SQL } from 'bun';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';
import { bootOnFreePort } from '../../helpers/freePort.ts';
import { jsonCsrfHeaders, mergeCookies } from '../../helpers/jsonCsrf';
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
	mfa_enabled: number | boolean;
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

async function withApp(
	tenancy: 'none' | 'rls',
	verify: (app: string, admin: SQL) => Promise<void>,
) {
	const root = await mkdtemp(join(tmpdir(), 'strata-mfa-enroll-'));

	const name = `mfa_enroll_${crypto.randomUUID().replaceAll('-', '')}`;

	let control: SQL | undefined, admin: SQL | undefined;

	let created = false;

	let operations: Awaited<ReturnType<typeof createOperationsRole>> | undefined;

	try {
		const flags = parseFixtureArgs([
			'app',
			'--frontend=react',
			`--tenancy=${tenancy}`,
			'--auth=cookie-token-jwt',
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
			FRONTEND_MODE: 'react',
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

		control = new SQL(adminSource);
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

		admin = new SQL(a.href);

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

	const csrf = await jsonCsrfHeaders(origin);

	let cookie = csrf.cookie;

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
				'x-csrf-token': csrf.token,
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

	const jwtResponse = await request('/api/auth/token', {
		email,
		password,
		...(proofs ? { mfa_code: proofs[proofIndex++] } : {}),
	});

	expect(jwtResponse.status).toBe(200);
	const jwt: unknown = await jwtResponse.json();

	if (!jwt || typeof jwt !== 'object' || !('token' in jwt) || typeof jwt.token !== 'string') {
		throw new Error('Missing JWT');
	}

	const bearers = [token.token, jwt.token];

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
		request('/confirm-password', new URLSearchParams({ password, _token: csrf.token }));

	const setup = async () => {
		const page = await request('/account/mfa');

		expect(page.status).toBe(200);
		const secret = (await page.text()).match(/name="secret" value="([^"]+)"/)?.[1];

		if (!secret) {
			throw new Error('Missing setup secret');
		}

		return secret;
	};

	const submit = (secret: string, options?: { destination?: string; signal?: AbortSignal }) =>
		request(
			'/account/mfa',
			new URLSearchParams({ secret, code: generateTotp(secret), _token: csrf.token }),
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
					selectedUsers(database).create({
						name: 'Fixture',
						email: 'mfa@example.test',
						password: await hashPassword(password),
						is_admin: false,
						email_verified_at: new Date().toISOString(),
					}),
				);

				const id = Number(user.get('id'));

				const neighbor = await run(async (database) =>
					selectedUsers(database).create({
						name: 'Neighbor',
						email: 'neighbor@example.test',
						password: await hashPassword(password),
						is_admin: false,
						email_verified_at: new Date().toISOString(),
					}),
				);

				const actor = await client(origin, user.get('email'), password);

				const other = await client(origin, neighbor.get('email'), password);

				expect((await actor.confirm()).status).toBe(302);
				const secret = await actor.setup();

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
				]) {
					await admin.unsafe(
						`CREATE TRIGGER reject_enrollment BEFORE ${operation} ON ${table} FOR EACH ROW WHEN (${predicate}) EXECUTE FUNCTION reject_enrollment()`,
					);
					try {
						expect((await actor.submit(secret)).status).toBe(400);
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
					]) {
						expect(row.get(key)).toEqual(before.get(key));
					}

					expect(await actor.statuses()).toEqual([200, 200, 200]);
					expect(await other.statuses()).toEqual([200, 200, 200]);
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
				attempt = actor.submit(secret, {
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
				).toBe(secret);
				abort.abort();
				expect(await outcome).toBe('aborted');
				release();
				expect(forwards).toBe(1);
				// Replay the supplied revoked proof before a status response expires its cookie.
				// Enrollment revoked this supplied session proof; reject replay without a login loop.
				const replay = await actor.submit(secret);

				expect(replay.status).toBe(401);
				expect(replay.headers.get('location')).toBeNull();
				expect(await actor.statuses()).toEqual([401, 401, 401]);
				expect(await replay.text()).not.toContain('<h2>Recovery codes</h2>');
				expect(
					(await run(async (database) => selectedUsers(database).findOrFail(id))).get(
						'mfa_recovery_codes',
					),
				).toBe(committed.get('mfa_recovery_codes'));
				const fresh = await client(origin, user.get('email'), password, [
					generateTotp(secret, Math.floor(Date.now() / 30_000) + 1),
					String(undeliveredCodes[0]),
					String(undeliveredCodes[1]),
				]);

				expect((await fresh.confirm()).status).toBe(302);
				const replacementSecret = await fresh.setup();

				const replacement = await fresh.submit(replacementSecret);

				expect(replacement.status).toBe(200);
				const codes = recoveryCodes(await replacement.text());

				const final = await run(async (database) => selectedUsers(database).findOrFail(id));

				expect(revealMfaSecret(final.get('mfa_secret'), createMfaSecretCodec(process.env))).toBe(
					replacementSecret,
				);
				expect(JSON.parse(final.get('mfa_recovery_codes'))).toEqual(
					codes.map((code) => hashRecoveryCode(code, resolveTokenPepper(process.env))),
				);
				expect(final.get('mfa_recovery_codes')).not.toBe(committed.get('mfa_recovery_codes'));
				expect(await fresh.statuses()).toEqual([401, 401, 401]);
				expect(await other.statuses()).toEqual([200, 200, 200]);
				const renewed = await client(origin, user.get('email'), password, codes);

				expect((await renewed.request('/account/mfa')).status).toBe(200);
				expect(await renewed.statuses()).toEqual([200, 200, 200]);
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
	'generated Postgres RLS initial and replacement races reject stale writes and disclose only the winning recovery page',
	async () =>
		withApp('rls', async (app, admin) => {
			const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

			const { User } = await import(join(app, 'src/models/User.ts'));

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
					"INSERT INTO tenant (id,slug) VALUES (1,'guest'),(2,'race-initial'),(3,'neighbor'),(4,'race-replacement')",
				);
				const password = 'Initial!Password123';

				const neighbor = await run(async (database) =>
					selectedUsers(database).create({
						name: 'Neighbor',
						tenant_id: 3,
						email: 'neighbor@example.test',
						password: await hashPassword(password),
						is_admin: false,
						email_verified_at: new Date().toISOString(),
					}),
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
				const other = await client(origin, neighbor.get('email'), password, undefined, 3);

				for (const replacement of [false, true]) {
					const email = `race-${replacement}@example.test`;

					const tenant = replacement ? 4 : 2;

					const user = await run(async (database) =>
						selectedUsers(database).create({
							name: 'Race',
							tenant_id: tenant,
							email,
							password: await hashPassword(password),
							is_admin: false,
							email_verified_at: new Date().toISOString(),
						}),
					);

					const id = Number(user.get('id'));

					let previousCodes: string[] | undefined;

					if (replacement) {
						const initial = await client(origin, email, password, undefined, tenant);

						expect((await initial.confirm()).status).toBe(302);
						const previousSecret = await initial.setup();

						const enrolled = await initial.submit(previousSecret);

						expect(enrolled.status).toBe(200);
						previousCodes = recoveryCodes(await enrolled.text());
					}

					const actors = await Promise.all([
						client(origin, email, password, previousCodes?.slice(0, 3), tenant),
						client(origin, email, password, previousCodes?.slice(3, 6), tenant),
					]);

					for (const actor of actors) {
						expect((await actor.confirm()).status).toBe(302);
					}

					const secrets = await Promise.all(actors.map((a) => a.setup()));

					expect(secrets[0]).not.toBe(secrets[1]);
					let ready = () => {};

					let acquisitionFailed = (_error: unknown) => {};

					const acquired = new Promise<void>((resolve, reject) => {
							ready = resolve;
							acquisitionFailed = reject;
						}),
						gate = new Promise<void>((r) => (release = r));

					held = admin.begin(async (tx) => {
						await tx.unsafe('LOCK TABLE users IN SHARE MODE');
						ready();
						await gate;
					});
					void held.catch(acquisitionFailed);
					await acquired;
					attempts = Promise.all(
						actors.map((actor, index) => {
							const secret = secrets[index];

							if (!secret) {
								throw new Error('Missing concurrent setup secret');
							}

							return actor.submit(secret);
						}),
					);
					let waiting = 0;

					const deadline = Date.now() + 7000;

					do {
						const [row] = await admin.unsafe(
							"SELECT COUNT(*)::int AS waiting FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%UPDATE%users%'",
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
						winningSecret = secrets[winner];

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
					for (const actor of actors) {
						expect(await actor.statuses()).toEqual([401, 401, 401]);
					}

					expect(await other.statuses()).toEqual([200, 200, 200]);
					const login = await client(origin, email, password, codes, tenant);

					expect(await login.statuses()).toEqual([200, 200, 200]);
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
