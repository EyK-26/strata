import { afterEach, expect, test } from 'bun:test';

import {
	CookieSessionAuthManager,
	CookieSessionGuard,
	CookieSessionStore,
	type SessionUser,
} from '@getstrata/bootstrap/web/session';
import {
	isAccountActive,
	isAuthUserActive,
	matchesAuthVersion,
} from '@getstrata/core/auth/accountState';
import type { AuthUser } from '@getstrata/core/auth/authContext';
import { BasicAuthGuard } from '@getstrata/core/auth/basicAuthGuard';
import { ApiTokenGuard, AuthManager, DatabaseTokenGuard } from '@getstrata/core/auth/guard';
import { type JwtPayload, signJwt } from '@getstrata/core/auth/jwt';
import { JwtGuard } from '@getstrata/core/auth/jwtGuard';
import { hashPassword } from '@getstrata/core/auth/password';
import { completePasswordLogin } from '@getstrata/core/auth/passwordLogin';
import {
	createSessionCookie,
	createSessionReader,
	readSession,
	sessionCookieName,
	sessionCookieOptionsFromEnvironment,
} from '@getstrata/core/auth/sessionCookie';
import { SessionGuard } from '@getstrata/core/auth/sessionGuard';
import type {
	AuthCredentialVerifier,
	AuthEmailLookup,
	AuthUserDirectory,
	AuthUserRecord,
} from '@getstrata/core/contracts/authUserDirectory';
import type { ScopedPolicy } from '@getstrata/core/contracts/persistence';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import type { DatabaseSession } from '@getstrata/core/database/session';

import { authFixtureOutcome } from '../helpers/authOutcome';
import { withBoundDatabase } from '../helpers/boundRepositoryHarness';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';
import { withPolicyPersistence } from '../helpers/policyPersistence';

const secret = 'account-admission-fixture-secret-at-least-32-characters';

const original = { ...process.env };

afterEach(() => {
	for (const key of Object.keys(process.env)) {
		if (!(key in original)) {
			delete process.env[key];
		}
	}

	Object.assign(process.env, original);
});
function sessionGuard(directory: AuthUserDirectory) {
	return new SessionGuard(directory, {
		read: createSessionReader({
			cookieName: sessionCookieName(process.env),
			secret,
			ttlSeconds: 60 * 60 * 24 * 30,
		}),
		hasCredential: (request) => request.headers.has('cookie'),
		abilities: (role) => (role === 'admin' ? ['*'] : []),
		validity: directory.hasActiveBrowserSession
			? (directory as Required<Pick<AuthUserDirectory, 'hasActiveBrowserSession'>>)
			: null,
	});
}

function basic(directory: AuthUserDirectory) {
	const persistRecovery = async () => {
		throw new Error('No recovery proof may be consumed by these account admission fixtures.');
	};

	const emailLookup = directory.findByEmail ? (directory as AuthEmailLookup) : undefined;

	const credentials = directory.verifyCredentials
		? (directory as AuthCredentialVerifier)
		: undefined;

	return emailLookup
		? new BasicAuthGuard({
				mfaSecrets: createMfaSecretCodec({ KMS_ENCRYPTION_KEYRING: encryptionKeyring() }),
				accounts: directory,
				emailLookup,
				credentials,
				persistRecovery,
			})
		: new BasicAuthGuard({
				mfaSecrets: createMfaSecretCodec({ KMS_ENCRYPTION_KEYRING: encryptionKeyring() }),
				accounts: directory,
				credentials: credentials as AuthCredentialVerifier,
				persistRecovery,
			});
}

function cookieRequest(header: string) {
	return new Request('http://localhost/account', {
		headers: { cookie: header.split(';')[0] ?? '' },
	});
}

function bearer(token: string) {
	return new Request('http://localhost/account', { headers: { authorization: `Bearer ${token}` } });
}

/** Records a custom directory may return at runtime despite the type: missing or mistyped state. */
const MALFORMED_ACCOUNT_STATES: readonly Record<string, unknown>[] = [
	{ is_active: undefined },
	{ auth_version: undefined },
	{ is_active: undefined, auth_version: undefined },
	{ is_active: 'true' },
	{ is_active: 1 },
	{ is_active: null },
	{ auth_version: '0' },
	{ auth_version: null },
	{ auth_version: -1 },
	{ auth_version: 0.5 },
	{ auth_version: Number.MAX_SAFE_INTEGER + 1 },
];

/** An active record at epoch 0 with one malformed state applied, as a custom directory returns it. */
function malformedRecord(state: Record<string, unknown>, extra: Partial<AuthUserRecord> = {}) {
	const record: AuthUserRecord = {
		id: 1,
		role: 'member',
		is_active: true,
		auth_version: 0,
		...extra,
	};

	return Object.assign(record, state);
}

function directoryFor(record: AuthUserRecord): AuthUserDirectory {
	return {
		async findByIdOrThrow() {
			return record;
		},
		async findByEmail() {
			return record;
		},
		async resolveUserFromToken() {
			return { authVersion: 0, id: record.id, role: record.role, isActive: record.is_active };
		},
	};
}

test('JWT account status and version reject disabled and stale proofs even at an equal timestamp', async () => {
	const now = Date.now,
		instant = now();

	Date.now = () => instant;
	try {
		const record = {
			id: 1,
			role: 'member',
			is_active: false,
			auth_version: 0,
			session_valid_after: new Date(instant),
		};

		const guard = new JwtGuard({ secret, directory: directoryFor(record) });

		const old = signJwt({ sub: 1, authVersion: 0 }, { secret });

		expect(await guard.resolve(bearer(old))).toBeNull();
		record.is_active = true;
		record.auth_version = 1;
		expect(await guard.resolve(bearer(old))).toBeNull();
		const fresh = signJwt({ sub: 1, authVersion: 1 }, { secret });

		expect(await guard.resolve(bearer(fresh))).toMatchObject({ id: 1 });
		for (const value of [undefined, -1, 0, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
			const malformed: JwtPayload = { sub: 1 };

			Object.assign(malformed, { authVersion: value }); // Signed malformed fixture, not a production issuance path.
			expect(await guard.resolve(bearer(signJwt(malformed, { secret })))).toBeNull();
		}

		// A record without a valid status and epoch fails closed, whatever the token carries.
		for (const state of MALFORMED_ACCOUNT_STATES) {
			const unversioned = new JwtGuard({ secret, directory: directoryFor(malformedRecord(state)) });

			for (const claims of [{ sub: 1 }, { sub: 1, authVersion: 0 }]) {
				expect(await unversioned.resolve(bearer(signJwt(claims, { secret })))).toBeNull();
			}
		}
	} finally {
		Date.now = now;
	}
});

test('versioned signed sessions reject stale or missing versions and records without account state', async () => {
	process.env.SESSION_SECRET = secret;
	const record = { id: 1, role: 'member', is_active: true, auth_version: 0 };

	const guard = sessionGuard(directoryFor(record));

	const old = createSessionCookie(
		1,
		{ authVersion: 0 },
		sessionCookieOptionsFromEnvironment(process.env),
	);

	expect(
		readSession(cookieRequest(old), sessionCookieOptionsFromEnvironment(process.env)),
	).toMatchObject({ userId: 1, authVersion: 0 });
	expect(await guard.resolve(cookieRequest(old))).toMatchObject({ id: 1 });
	record.is_active = false;
	expect(await guard.resolve(cookieRequest(old))).toBeNull();
	record.is_active = true;
	record.auth_version = 1;
	expect(await guard.resolve(cookieRequest(old))).toBeNull();
	expect(
		await guard.resolve(
			cookieRequest(createSessionCookie(1, {}, sessionCookieOptionsFromEnvironment(process.env))),
		),
	).toBeNull();
	for (const remember of [false, true]) {
		const fresh = createSessionCookie(
			1,
			{ authVersion: 1, remember },
			sessionCookieOptionsFromEnvironment(process.env),
		);

		expect(await guard.resolve(cookieRequest(fresh))).toMatchObject({ id: 1 });
		const encoded = fresh.split(';')[0] ?? '';

		const damaged = encoded.replace(/.$/, (x) => (x === '0' ? '1' : '0'));

		expect(
			readSession(
				new Request('http://localhost', { headers: { cookie: damaged } }),
				sessionCookieOptionsFromEnvironment(process.env),
			),
		).toBeNull();
	}

	for (const authVersion of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
		expect(() =>
			createSessionCookie(1, { authVersion }, sessionCookieOptionsFromEnvironment(process.env)),
		).toThrow();
	}

	for (const state of MALFORMED_ACCOUNT_STATES) {
		const unversioned = sessionGuard(directoryFor(malformedRecord(state)));

		for (const options of [{}, { remember: true }, { authVersion: 0 }]) {
			expect(
				await unversioned.resolve(
					cookieRequest(
						createSessionCookie(1, options, sessionCookieOptionsFromEnvironment(process.env)),
					),
				),
			).toBeNull();
		}
	}
});

test('disabled password and Basic paths deny before accepting MFA or consuming recovery', async () => {
	const record = {
		id: 1,
		role: 'member',
		password: await hashPassword('Fixture!Password123'),
		is_active: false,
		auth_version: 0,
		mfa_enabled: true,
		mfa_secret: null,
		mfa_recovery_codes: '[]',
	};

	expect(
		completePasswordLogin(
			record,
			{},
			createMfaSecretCodec({ KMS_ENCRYPTION_KEYRING: encryptionKeyring() }),
		),
	).toEqual({
		ok: false,
		error: 'account_inactive',
	});
	const request = new Request('http://localhost/account', {
		headers: { authorization: `Basic ${btoa('fixture@example.test:Fixture!Password123')}` },
	});

	expect(await basic(directoryFor(record)).resolve(request)).toBeNull();
	// Exercise verifyCredentials fallback as well as the stored-password path.
	const fallback = directoryFor({ ...record, password: null });

	delete fallback.findByEmail;
	let fallbackCalls = 0;

	fallback.verifyCredentials = async () => {
		fallbackCalls++;

		return { isActive: true, authVersion: 0, id: 1, role: 'member' };
	};
	expect(await basic(fallback).resolve(request)).toBeNull();
	expect(fallbackCalls).toBe(1);
	expect(
		completePasswordLogin(
			{ auth_version: 0, is_active: false, mfa_enabled: false },
			{},
			createMfaSecretCodec({ KMS_ENCRYPTION_KEYRING: encryptionKeyring() }),
		),
	).toEqual({
		ok: false,
		error: 'account_inactive',
	});
	expect(
		completePasswordLogin(
			{ is_active: true, auth_version: 0, mfa_enabled: false },
			{},
			createMfaSecretCodec({ KMS_ENCRYPTION_KEYRING: encryptionKeyring() }),
		),
	).toEqual({ ok: true });
});

test('password sign-in and Basic refuse a record without valid account state', async () => {
	const password = await hashPassword('Fixture!Password123');

	const request = new Request('http://localhost/account', {
		headers: { authorization: `Basic ${btoa('fixture@example.test:Fixture!Password123')}` },
	});

	for (const state of MALFORMED_ACCOUNT_STATES) {
		const record = malformedRecord(state, { password, mfa_enabled: false });

		// The typed sign-in outcome, before any MFA check.
		expect(
			completePasswordLogin(
				record,
				{},
				createMfaSecretCodec({ KMS_ENCRYPTION_KEYRING: encryptionKeyring() }),
			),
		).toEqual({ ok: false, error: 'account_inactive' });
		// Basic through the email lookup and stored password.
		expect(await basic(directoryFor(record)).resolve(request)).toBeNull();

		// Basic through a credential verifier, with the account read back by id.
		const verified = directoryFor({ ...record, password: null });

		delete verified.findByEmail;
		verified.verifyCredentials = async () => ({
			isActive: true,
			authVersion: 0,
			id: 1,
			role: 'member',
		});
		expect(await basic(verified).resolve(request)).toBeNull();
	}
});

test('opaque and static guards reject explicitly inactive principals and AuthManager enforces custom guard results', async () => {
	const record = { id: 1, role: 'member', is_active: false, auth_version: 0 };

	const opaque = new DatabaseTokenGuard(directoryFor(record));

	expect(await opaque.resolve(bearer('opaque-fixture'))).toBeNull();
	expect(
		new ApiTokenGuard({
			token: 'static-fixture',
			user: { authVersion: 0, id: 1, isActive: false },
		}).resolve(bearer('static-fixture')),
	).toBeNull();
	const manager = new AuthManager({
		authenticate: () => authFixtureOutcome({ authVersion: 0, id: 1, isActive: false }),
	});

	expect(await manager.user(new Request('http://localhost'))).toBeNull();
	manager.registerGuard('api', {
		schemes: ['bearer'],
		authenticate: () => authFixtureOutcome({ authVersion: 0, id: 1, isActive: false }),
	});
	expect(await manager.user(bearer('opaque-fixture'))).toBeNull();
	record.is_active = true;
	expect(await opaque.resolve(bearer('opaque-fixture'))).toMatchObject({ id: 1 });
});

test('database-cookie stores reject disabled default/custom loaders and refuse explicitly disabled session creation', async () => {
	process.env.TENANCY_DRIVER = 'none';
	let active: unknown = false,
		writes = 0;

	const sql = {
		async unsafe<T>(query: string): Promise<T[]> {
			if (query.includes('FROM sessions')) {
				return [{ user_id: 1, expires_at: new Date(Date.now() + 60000), auth_version: 0 }] as T[];
			}

			if (query.includes('FROM users')) {
				return [
					{
						id: 1,
						name: 'Fixture',
						email: 'fixture@example.test',
						is_active: active,
						auth_version: 0,
					},
				] as T[];
			}

			writes++;

			return [];
		},
	};

	const user: SessionUser = {
		is_active: true,
		auth_version: 0,
		id: 1,
		name: 'Fixture',
		email: 'fixture@example.test',
	};

	await withPolicyPersistence(sql, async ({ database, policy }) => {
		const store = new CookieSessionStore(database, policy, secret, {
				production: false,
				rls: false,
			}),
			request = cookieRequest(store.cookieHeader(user, 'fixture-session'));

		const guard = new CookieSessionGuard(store, () => ({ isActive: true, authVersion: 0, id: 1 }));

		// PostgreSQL returns BOOLEAN columns as booleans; the numeric and string forms of
		// removed drivers fail closed.
		// A missing status fails closed too.
		for (const disabled of [false, 0, '0', 1, '1', null, 'false', undefined]) {
			active = disabled;
			expect(await guard.resolve(request)).toBeNull();
		}

		active = true;
		expect(await guard.resolve(request)).toMatchObject({ id: 1 });

		const custom = new CookieSessionStore(
			database,
			policy,
			secret,
			{ production: false, rls: false },
			undefined,
			undefined,
			async () => ({
				...user,
				is_active: false,
			}),
		);

		expect(
			await new CookieSessionGuard(custom, () => ({
				isActive: true,
				authVersion: 0,
				id: 1,
			})).resolve(request),
		).toBeNull();
		await expect(store.create({ ...user, is_active: false })).rejects.toThrow();
		await expect(store.create({ ...user, auth_version: -1 })).rejects.toThrow();

		for (const state of MALFORMED_ACCOUNT_STATES) {
			await expect(store.create(Object.assign({ ...user }, state))).rejects.toThrow();
		}

		expect(writes).toBe(0);
	});
});

test('native HTTP resolution rechecks live status across cookie, opaque, JWT and Basic requests', async () => {
	process.env.TENANCY_DRIVER = 'none';
	const record = {
		id: 1,
		role: 'member',
		name: 'Fixture',
		email: 'fixture@example.test',
		password: await hashPassword('Fixture!Password123'),
		is_active: true,
		auth_version: 0,
	};

	const directory = directoryFor(record);

	await withBoundDatabase(
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
			},
			connection: { unsafe: async () => [] },
		},
		async (database, invoke, policy) => {
			const makeStore = (selected: DatabaseSession, scoped: ScopedPolicy) =>
				new CookieSessionStore(
					selected,
					scoped,
					secret,
					{ production: false, rls: false },
					undefined,
					undefined,
					async () => ({
						auth_version: record.auth_version,
						id: 1,
						name: record.name,
						email: record.email,
						is_active: record.is_active,
					}),
				);

			const store = makeStore(database, policy);

			const cookie =
				store
					.cookieHeader(
						{ is_active: true, auth_version: 0, id: 1, name: record.name, email: record.email },
						'fixture-session',
					)
					.split(';')[0] ?? '';

			const headers: Record<string, string>[] = [
				{ cookie },
				{ authorization: 'Bearer opaque-fixture' },
				{ authorization: `Bearer ${signJwt({ sub: 1, authVersion: 0 }, { secret })}` },
				{ authorization: `Basic ${btoa('fixture@example.test:Fixture!Password123')}` },
			];

			const server = Bun.serve({
				port: 0,
				async fetch(request) {
					return invoke(
						async (selected, scoped) => {
							const auth = new CookieSessionAuthManager(makeStore(selected, scoped));

							auth.registerGuard('api', new DatabaseTokenGuard(directory));
							auth.registerGuard('jwt', new JwtGuard({ secret, directory }));
							auth.registerGuard('basic', basic(directory));

							return new Response(null, { status: (await auth.check(request)) ? 200 : 401 });
						},
						{ kind: 'request' },
					);
				},
			});

			try {
				const statuses = () =>
					Promise.all(
						headers.map(async (h) => {
							const response = await fetch(`http://localhost:${server.port}`, { headers: h });

							await response.text();

							return response.status;
						}),
					);

				expect(await statuses()).toEqual([200, 200, 200, 200]);
				record.is_active = false;
				record.auth_version++;
				expect(await statuses()).toEqual([401, 401, 401, 401]);
				record.is_active = true;
				const response = await fetch(`http://localhost:${server.port}`, { headers: headers[2] });

				expect(response.status).toBe(401);
				await response.text();
			} finally {
				await server.stop(true);
			}
		},
	);
});

test('required account state fails closed for missing or malformed status and epochs', () => {
	expect(isAccountActive({ is_active: true, auth_version: 0 })).toBe(true);
	expect(isAccountActive({ is_active: false, auth_version: 0 })).toBe(false);
	for (const state of MALFORMED_ACCOUNT_STATES) {
		expect(isAccountActive(malformedRecord(state))).toBe(false);
	}

	expect(isAuthUserActive({ isActive: true, authVersion: 0 })).toBe(true);
	expect(isAuthUserActive({ isActive: true, authVersion: 7 })).toBe(true);
	expect(isAuthUserActive({ isActive: false, authVersion: 0 })).toBe(false);
	// A principal from a custom guard or resolver without live state, or with values of another
	// type, fails closed.
	for (const state of [
		{},
		{ isActive: true },
		{ authVersion: 0 },
		{ isActive: 'true', authVersion: 0 },
		{ isActive: 1, authVersion: 0 },
		{ isActive: true, authVersion: '0' },
		{ isActive: true, authVersion: -1 },
		{ isActive: true, authVersion: 0.5 },
		{ isActive: true, authVersion: Number.MAX_SAFE_INTEGER + 1 },
	]) {
		expect(isAuthUserActive(state as Pick<AuthUser, 'isActive' | 'authVersion'>)).toBe(false);
	}

	for (const state of [null, 0, 1, 'false', '']) {
		const record: AuthUserRecord = { id: 1, role: 'member', is_active: true, auth_version: 0 };

		Object.assign(record, { is_active: state });
		expect(isAccountActive(record)).toBe(false);
	}

	// Neither side may omit the epoch: an unversioned credential never matches.
	expect(matchesAuthVersion(undefined, undefined)).toBe(false);
	expect(matchesAuthVersion(0, undefined)).toBe(false);
	expect(matchesAuthVersion(0, 0)).toBe(true);
	for (const current of [-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
		expect(matchesAuthVersion(current, current)).toBe(false);
	}

	for (const issued of [
		undefined,
		null,
		'0',
		-1,
		0.5,
		Number.NaN,
		1,
		Number.MAX_SAFE_INTEGER + 1,
	]) {
		expect(matchesAuthVersion(issued, 0)).toBe(false);
	}
});

test('versioned session parsing rejects malformed fields, expires and preserves configured cookie flags', () => {
	process.env.SESSION_SECRET = secret;
	process.env.SESSION_TTL_SECONDS = '60';
	process.env.SESSION_COOKIE_NAME = 'account-fixture';
	process.env.APP_ENV = 'production';
	const originalNow = Date.now,
		now = originalNow();

	Date.now = () => now;
	try {
		const cookie = createSessionCookie(
			1,
			{ authVersion: 0 },
			sessionCookieOptionsFromEnvironment(process.env),
		);

		expect(cookie).toContain('account-fixture=');
		expect(cookie).toContain('HttpOnly; SameSite=Lax');
		expect(cookie).toContain('; Secure');
		const pair = cookie.split(';')[0] ?? '',
			separator = pair.indexOf('='),
			parts = decodeURIComponent(pair.slice(separator + 1)).split('.');

		for (const [index, value] of [
			[1, '0'],
			[1, '01'],
			[2, '9007199254740992'],
			[3, '0'],
			[4, '-1'],
			[4, 'x'],
			[4, ''],
		] as const) {
			const mutated = [...parts];

			mutated[index] = value;
			expect(
				readSession(
					cookieRequest(`${pair.slice(0, separator + 1)}${encodeURIComponent(mutated.join('.'))}`),
					sessionCookieOptionsFromEnvironment(process.env),
				),
			).toBeNull();
		}

		Date.now = () => now + 61000;
		expect(
			readSession(cookieRequest(cookie), sessionCookieOptionsFromEnvironment(process.env)),
		).toBeNull();
	} finally {
		Date.now = originalNow;
	}
});

test('malformed session cookie encoding is denied through native HTTP and shared session readers', async () => {
	process.env.SESSION_COOKIE_NAME = 'malformed-fixture';
	process.env.SESSION_SECRET = secret;
	const sql = {
		unsafe: async () => {
			throw new Error('Invalid cookies must not reach storage.');
		},
	};

	await withBoundDatabase(
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
			},
			connection: sql,
		},
		async (_database, invoke) => {
			const server = Bun.serve({
				port: 0,
				async fetch(request) {
					return invoke(
						async (database, policy) => {
							const store = new CookieSessionStore(
								database,
								policy,
								secret,
								{ production: false, rls: false },
								'malformed-fixture',
							);

							return new Response(null, {
								status: (await new CookieSessionGuard(store).resolve(request)) ? 200 : 401,
							});
						},
						{ kind: 'request' },
					);
				},
			});

			try {
				for (const value of ['%', '%E0%A4', '%GG']) {
					const response = await fetch(`http://localhost:${server.port}`, {
						headers: { cookie: `malformed-fixture=${value}` },
					});

					expect(response.status).toBe(401);
					await response.text();
					expect(
						readSession(
							cookieRequest(`malformed-fixture=${value}`),
							sessionCookieOptionsFromEnvironment(process.env),
						),
					).toBeNull();
				}
			} finally {
				await server.stop(true);
			}
		},
	);
});

test('database cookie epochs fence stale rows independently of transaction-start timestamps', async () => {
	let sessionVersion = 3;

	const sql = {
		async unsafe<T>(query: string): Promise<T[]> {
			return (
				query.includes('FROM sessions')
					? [{ user_id: 1, session_created_at: new Date(1000), auth_version: sessionVersion }]
					: [
							{
								id: 1,
								name: 'Fixture',
								email: 'fixture@example.test',
								is_active: true,
								auth_version: 3,
								session_valid_after: new Date(2000),
							},
						]
			) as T[];
		},
	};

	await withPolicyPersistence(sql, async ({ database, policy }) => {
		const store = new CookieSessionStore(database, policy, secret, {
			production: false,
			rls: false,
		});

		const request = cookieRequest(
			store.cookieHeader(
				{ is_active: true, auth_version: 0, id: 1, name: 'Fixture', email: 'fixture@example.test' },
				'fixture-session',
			),
		);

		expect(await store.read(request)).toMatchObject({ id: 1, auth_version: 3 });
		sessionVersion = 2;
		expect(await store.read(request)).toBeNull();
	});
});
