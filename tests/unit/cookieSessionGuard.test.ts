import { describe, expect, test } from 'bun:test';

import {
	CookieSessionAuthManager,
	CookieSessionGuard,
	CookieSessionStore,
	createCookieSessionAuthManager,
	type SessionUser,
} from '@getstrata/bootstrap/web/session';
import {
	createSessionCookie,
	sessionCookieName,
	sessionCookieOptionsFromEnvironment,
} from '@getstrata/core/auth/sessionCookie';
import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';

import { withPolicyPersistence } from '../helpers/policyPersistence';

function createFakeSql(user: SessionUser & { session_valid_after?: Date | string | null }) {
	const sessions = new Map<
		string,
		{
			userId: number;
			expiresAt: Date;
			userAgent: string | null;
			ipAddress: string | null;
			lastActiveAt: Date | null;
			createdAt: Date;
		}
	>();

	let lastInsertExpires: unknown;

	return {
		sessions,
		lastInsertExpires: () => lastInsertExpires,
		async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
			if (query.includes('INSERT INTO sessions')) {
				const [id, userId, expires, userAgent, ipAddress] = params as [
					string,
					number,
					Date | string,
					string | null | undefined,
					string | null | undefined,
				];

				lastInsertExpires = expires;
				sessions.set(id, {
					userId,
					expiresAt: new Date(expires),
					userAgent: userAgent ?? null,
					ipAddress: ipAddress ?? null,
					lastActiveAt: new Date(),
					createdAt: new Date(),
				});

				return [] as T[];
			}

			if (query.includes('DELETE FROM sessions') && query.includes('user_id')) {
				const userId = Number(params[0]);

				const keepId = String(params[1]);

				for (const [id, session] of [...sessions.entries()]) {
					if (session.userId === userId && id !== keepId) {
						sessions.delete(id);
					}
				}

				return [] as T[];
			}

			if (query.includes('DELETE FROM sessions')) {
				sessions.delete(String(params[0]));

				return [] as T[];
			}

			if (query.includes('UPDATE sessions SET last_active_at')) {
				const session = sessions.get(String(params[0]));

				if (session) {
					session.lastActiveAt = new Date();
				}

				return [] as T[];
			}

			if (query.includes('FROM sessions') && query.includes('user_id = ')) {
				const userId = Number(params[0]);

				return [...sessions.entries()]
					.filter(
						([, session]) => session.userId === userId && session.expiresAt.getTime() > Date.now(),
					)
					.map(([id, session]) => ({
						id,
						user_id: session.userId,
						user_agent: session.userAgent,
						ip_address: session.ipAddress,
						last_active_at: session.lastActiveAt,
						expires_at: session.expiresAt,
					})) as T[];
			}

			if (query.includes('FROM users')) {
				return [
					{
						id: user.id,
						user_id: user.id,
						name: user.name,
						first_name: (user as SessionUser & { first_name?: string }).first_name,
						last_name: (user as SessionUser & { last_name?: string }).last_name,
						email: user.email,
						learn_subscriber: user.learn_subscriber ?? false,
						is_admin: user.is_admin ?? false,
						created_at: new Date(0),
						session_valid_after: user.session_valid_after ?? null,
						...(user.email_verified_at !== undefined
							? { email_verified_at: user.email_verified_at }
							: {}),
					},
				] as T[];
			}

			if (query.includes('FROM sessions')) {
				const sessionId = String(params[0]);

				const session = sessions.get(sessionId);

				if (!session || session.expiresAt.getTime() <= Date.now()) {
					return [] as T[];
				}

				return [
					{
						user_id: session.userId,
						expires_at: session.expiresAt,
						session_created_at: session.createdAt,
					},
				] as T[];
			}

			return [] as T[];
		},
	};
}

describe('CookieSessionGuard', () => {
	test('AuthManager.resolve maps a store cookie, not HMAC strata_session', async () => {
		const user: SessionUser = {
			id: 9,
			name: 'Ada',
			email: 'ada@example.test',
			is_admin: true,
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(
			sql,
			async ({ database, policy }) => {
				const store = new CookieSessionStore(
					database,
					policy,
					'session-secret',
					{ production: false, rls: false },
					'strata_session',
				);

				const auth = new CookieSessionAuthManager(store, (sessionUser) => ({
					id: sessionUser.id,
					role: sessionUser.is_admin
						? 'admin'
						: sessionUser.learn_subscriber
							? 'subscriber'
							: 'member',
				}));

				const sessionId = await store.create(user);

				const cookie = store.cookieHeader(user, sessionId).split(';')[0] ?? '';

				expect(
					await auth.resolve(new Request('http://example.test/', { headers: { cookie } })),
				).toEqual({ id: 9, role: 'admin' });
				expect(cookie.startsWith('strata_session=')).toBe(true);

				const hmacCookie =
					createSessionCookie(9, {}, sessionCookieOptionsFromEnvironment(process.env)).split(
						';',
					)[0] ?? '';

				expect(hmacCookie.startsWith(`${sessionCookieName(process.env)}=`)).toBe(true);
				expect(
					await auth.resolve(
						new Request('http://example.test/', { headers: { cookie: hmacCookie } }),
					),
				).toBeNull();
			},
			{ driver: 'pgsql' },
		);
	});

	test('uses the explicitly selected live SQL session without ambient resolution', async () => {
		const user: SessionUser = {
			id: 4,
			name: 'Member',
			email: 'member@example.test',
			is_admin: true,
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(
			sql,
			async ({ database, policy }) => {
				const store = new CookieSessionStore(
					database,
					policy,
					'session-secret',
					{ production: false, rls: false },
					'strata_session',
				);

				const auth = createCookieSessionAuthManager({
					selected: database,
					policy,
					production: false,
					rls: false,
					secret: 'session-secret',
					cookieName: 'strata_session',
				});

				const sessionId = await store.create(user);

				const cookie = store.cookieHeader(user, sessionId).split(';')[0] ?? '';

				expect(
					await auth.resolve(new Request('http://example.test/', { headers: { cookie } })),
				).toEqual({ id: 4, role: 'admin' });
				expect(
					await new CookieSessionGuard(store).resolve(new Request('http://example.test/')),
				).toBeNull();
			},
			{ driver: 'pgsql' },
		);
	});

	test('loadSessionUser replaces the default users-table query', async () => {
		const user: SessionUser = {
			id: 12,
			name: 'Pat',
			email: 'pat@example.test',
		};

		const sessions = new Map<string, SessionUser>();

		const sql = {
			async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
				if (query.includes('INSERT INTO sessions')) {
					sessions.set(String(params[0]), user);

					return [] as T[];
				}

				return [] as T[];
			},
		};

		await withPolicyPersistence(
			sql,
			async ({ database, policy }) => {
				const auth = createCookieSessionAuthManager({
					selected: database,
					policy,
					production: false,
					rls: false,
					secret: 'session-secret',
					cookieName: 'strata_session',
					loadSessionUser: async (_client, _policy, _rls, sessionId) =>
						sessions.get(sessionId) ?? null,
					mapUser: (sessionUser) => ({ id: sessionUser.id, role: 'member' }),
				});

				const signedIn = await auth.signIn(user);

				const request = new Request('http://example.test/', {
					headers: { cookie: signedIn.setCookie.split(';')[0] ?? '' },
				});

				expect(await auth.resolve(request)).toEqual({ id: 12, role: 'member' });
				expect(sessions.size).toBe(1);
			},
			{ driver: 'pgsql' },
		);
	});

	test('signIn and signOut set cookies and destroy the session row', async () => {
		const user: SessionUser = {
			id: 8,
			name: 'Sam',
			email: 'sam@example.test',
			is_admin: false,
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(
			sql,
			async ({ database, policy }) => {
				const auth = createCookieSessionAuthManager({
					selected: database,
					policy,
					production: false,
					rls: false,
					secret: 'session-secret',
					cookieName: 'strata_session',
				});

				expect(auth).toBeInstanceOf(CookieSessionAuthManager);

				const signedIn = await auth.signIn(user);

				expect(signedIn.sessionId.length).toBeGreaterThan(8);
				expect(signedIn.setCookie.startsWith('strata_session=')).toBe(true);
				expect(sql.sessions.has(signedIn.sessionId)).toBe(true);

				const cookie = signedIn.setCookie.split(';')[0] ?? '';

				const request = new Request('http://example.test/', { headers: { cookie } });

				expect(await auth.resolve(request)).toEqual({ id: 8, role: 'member' });

				const signedOut = await auth.signOut(request);

				expect(signedOut.setCookie).toContain('Max-Age=0');
				expect(sql.sessions.has(signedIn.sessionId)).toBe(false);
				expect(await auth.resolve(request)).toBeNull();
			},
			{ driver: 'pgsql' },
		);
	});

	test('signIn records the client address and user agent from the request context', async () => {
		const user: SessionUser = {
			id: 9,
			name: 'Ida',
			email: 'ida@example.test',
			is_admin: false,
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(
			sql,
			async ({ database, policy }) => {
				const auth = createCookieSessionAuthManager({
					selected: database,
					policy,
					production: false,
					rls: false,
					secret: 'session-secret',
					cookieName: 'strata_session',
				});

				const fromContext = await runWithRequestMeta(
					{ ipAddress: '203.0.113.9', userAgent: 'probe/1.0' },
					() => auth.signIn(user),
				);

				expect(sql.sessions.get(fromContext.sessionId)).toMatchObject({
					ipAddress: '203.0.113.9',
					userAgent: 'probe/1.0',
				});

				const explicit = await runWithRequestMeta(
					{ ipAddress: '203.0.113.9', userAgent: 'probe/1.0' },
					() => auth.signIn(user, { ipAddress: '198.51.100.1' }),
				);

				expect(sql.sessions.get(explicit.sessionId)).toMatchObject({
					ipAddress: '198.51.100.1',
					userAgent: 'probe/1.0',
				});

				const outside = await auth.signIn(user);

				expect(sql.sessions.get(outside.sessionId)).toMatchObject({
					ipAddress: null,
					userAgent: null,
				});
			},
			{ driver: 'pgsql' },
		);
	});

	test('signInRedirect and signOutRedirect attach Set-Cookie', async () => {
		const user: SessionUser = {
			id: 3,
			name: 'Lee',
			email: 'lee@example.test',
			is_admin: true,
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(
			sql,
			async ({ database, policy }) => {
				const auth = createCookieSessionAuthManager({
					selected: database,
					policy,
					production: false,
					rls: false,
					secret: 'session-secret',
					cookieName: 'strata_session',
					mapUser: (sessionUser) => ({
						id: sessionUser.id,
						role: sessionUser.is_admin ? 'admin' : 'member',
					}),
				});

				const login = await auth.signInRedirect(user, '/dashboard', 303);

				expect(login.status).toBe(303);
				expect(login.headers.get('location')).toBe('/dashboard');
				const setCookie = login.headers.get('set-cookie') ?? '';

				expect(setCookie.startsWith('strata_session=')).toBe(true);

				const cookie = setCookie.split(';')[0] ?? '';

				const request = new Request('http://example.test/', { headers: { cookie } });

				expect(await auth.resolve(request)).toEqual({ id: 3, role: 'admin' });

				const logout = await auth.signOutRedirect(request, '/login');

				expect(logout.status).toBe(302);
				expect(logout.headers.get('location')).toBe('/login');
				expect(logout.headers.get('set-cookie') ?? '').toContain('Max-Age=0');
			},
			{ driver: 'pgsql' },
		);
	});

	test('signOut without a session cookie still clears the cookie header', async () => {
		const sql = createFakeSql({
			id: 1,
			name: 'Guest',
			email: 'guest@example.test',
		});

		await withPolicyPersistence(
			sql,
			async ({ database, policy }) => {
				const auth = createCookieSessionAuthManager({
					selected: database,
					policy,
					production: false,
					rls: false,
					secret: 'session-secret',
				});

				const result = await auth.signOut(new Request('http://example.test/'));

				expect(result.setCookie).toContain('Max-Age=0');
				expect(sql.sessions.size).toBe(0);
			},
			{ driver: 'pgsql' },
		);
	});

	test('create stores browser metadata and listForUser returns live sessions', async () => {
		const user: SessionUser = {
			id: 11,
			name: 'Meta',
			email: 'meta@example.test',
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(
			sql,
			async ({ database, policy }) => {
				const store = new CookieSessionStore(
					database,
					policy,
					'session-secret',
					{ production: false, rls: false },
					'strata_session',
				);

				const sessionId = await store.create(user, {
					userAgent: 'HiroAppTest/1.0',
					ipAddress: '203.0.113.10',
				});

				const listed = await store.listForUser(11);

				expect(listed).toHaveLength(1);
				expect(listed[0]?.id).toBe(sessionId);
				expect(listed[0]?.user_agent).toBe('HiroAppTest/1.0');
				expect(listed[0]?.ip_address).toBe('203.0.113.10');
				expect(typeof sql.lastInsertExpires()).toBe('string');
				expect(String(sql.lastInsertExpires())).toMatch(/^\d{4}-\d{2}-\d{2}T/);
				await store.touch(sessionId);
				expect(sql.sessions.get(sessionId)?.lastActiveAt).toBeInstanceOf(Date);
			},
			{ driver: 'pgsql' },
		);
	});

	test('destroyOtherSessions keeps the current cookie row', async () => {
		const user: SessionUser = {
			id: 14,
			name: 'Keep',
			email: 'keep@example.test',
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(
			sql,
			async ({ database, policy }) => {
				const store = new CookieSessionStore(
					database,
					policy,
					'session-secret',
					{ production: false, rls: false },
					'strata_session',
				);

				const keep = await store.create(user, { userAgent: 'ThisDevice/1.0' });

				const other = await store.create(user, { userAgent: 'OtherDevice/1.0' });

				await store.destroyOtherSessions(14, keep);
				expect(sql.sessions.has(keep)).toBe(true);
				expect(sql.sessions.has(other)).toBe(false);
				expect(await store.listForUser(14)).toHaveLength(1);
			},
			{ driver: 'pgsql' },
		);
	});

	test('composes a display name from first_name and last_name', async () => {
		const user = {
			id: 21,
			name: '',
			first_name: 'Ada',
			last_name: 'Lovelace',
			email: 'ada@example.test',
			is_admin: true,
		} as SessionUser & { first_name: string; last_name: string };

		const sql = createFakeSql(user);

		await withPolicyPersistence(
			sql,
			async ({ database, policy }) => {
				const store = new CookieSessionStore(
					database,
					policy,
					'session-secret',
					{ production: false, rls: false },
					'strata_session',
				);

				let loadedName = '';

				const auth = new CookieSessionAuthManager(store, (sessionUser) => {
					loadedName = sessionUser.name;

					return {
						id: sessionUser.id,
						role: sessionUser.is_admin ? 'admin' : 'member',
					};
				});

				const sessionId = await store.create(user);

				const cookie = store.cookieHeader(user, sessionId).split(';')[0] ?? '';

				expect(
					await auth.resolve(new Request('http://example.test/', { headers: { cookie } })),
				).toEqual({ id: 21, role: 'admin' });
				expect(loadedName).toBe('Ada Lovelace');
			},
			{ driver: 'pgsql' },
		);
	});

	test('rejects a session row that has no created_at', async () => {
		const user: SessionUser = {
			id: 22,
			name: 'Missing',
			email: 'missing@example.test',
		};

		const sql = {
			async unsafe<T>(query: string): Promise<T[]> {
				if (query.includes('INSERT INTO sessions')) {
					return [] as T[];
				}

				if (query.includes('FROM sessions')) {
					return [
						{
							user_id: user.id,
							name: user.name,
							email: user.email,
							expires_at: new Date(Date.now() + 60_000),
						},
					] as T[];
				}

				return [] as T[];
			},
		};

		await withPolicyPersistence(
			sql,
			async ({ database, policy }) => {
				const store = new CookieSessionStore(
					database,
					policy,
					'session-secret',
					{ production: false, rls: false },
					'strata_session',
				);

				const auth = new CookieSessionAuthManager(store);

				const cookie = store.cookieHeader(user, 'session-without-created').split(';')[0] ?? '';

				expect(
					await auth.resolve(new Request('http://example.test/', { headers: { cookie } })),
				).toBeNull();
			},
			{ driver: 'pgsql' },
		);
	});

	test('compares session created_at to session_valid_after', async () => {
		const user: SessionUser & { session_valid_after: Date } = {
			id: 23,
			name: 'Watermark',
			email: 'watermark@example.test',
			session_valid_after: new Date(Date.now() + 60_000),
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(
			sql,
			async ({ database, policy }) => {
				const store = new CookieSessionStore(
					database,
					policy,
					'session-secret',
					{ production: false, rls: false },
					'strata_session',
				);

				const auth = new CookieSessionAuthManager(store);

				const sessionId = await store.create(user);

				const cookie = store.cookieHeader(user, sessionId).split(';')[0] ?? '';

				expect(
					await auth.resolve(new Request('http://example.test/', { headers: { cookie } })),
				).toBeNull();

				user.session_valid_after = new Date(Date.now() - 60_000);
				expect(
					await auth.resolve(new Request('http://example.test/', { headers: { cookie } })),
				).toEqual({ id: 23, role: 'member' });
			},
			{ driver: 'pgsql' },
		);
	});

	test('does not treat users.created_at as the session issued-at', async () => {
		const user: SessionUser & { session_valid_after: Date } = {
			id: 24,
			name: 'Join',
			email: 'join@example.test',
			session_valid_after: new Date(Date.now() - 5_000),
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(
			sql,
			async ({ database, policy }) => {
				const store = new CookieSessionStore(
					database,
					policy,
					'session-secret',
					{ production: false, rls: false },
					'strata_session',
				);

				const auth = new CookieSessionAuthManager(store);

				const sessionId = await store.create(user);

				const cookie = store.cookieHeader(user, sessionId).split(';')[0] ?? '';

				expect(
					await auth.resolve(new Request('http://example.test/', { headers: { cookie } })),
				).toEqual({ id: 24, role: 'member' });
			},
			{ driver: 'pgsql' },
		);
	});

	test('session create applies an identifier scope on the exact child when RLS is on', async () => {
		const calls: string[] = [];

		const pool = {
			async begin<T>(
				callback: (transaction: {
					unsafe: <R>(sql: string, params?: readonly unknown[]) => Promise<R[]>;
				}) => Promise<T>,
			) {
				calls.push('begin');

				return callback({
					unsafe: async <R>(query: string, params: readonly unknown[] = []) => {
						calls.push(`tx:${query} ${JSON.stringify(params)}`);

						return [] as R[];
					},
				});
			},
			async unsafe<T>(query: string, params: readonly unknown[] = []) {
				calls.push(`pool:${query} ${JSON.stringify(params)}`);

				return [] as T[];
			},
		};

		await withPolicyPersistence(
			pool,
			async ({ database, policy }) => {
				const user: SessionUser = { id: 31, name: 'Rls', email: 'rls@example.test' };

				const auth = createCookieSessionAuthManager({
					selected: database,
					policy,
					secret: 'session-secret',
					cookieName: 'strata_session',
					production: false,
					rls: true,
				});

				await auth.signIn(user);
				expect(calls).toContain('begin');
				expect(calls.some((line) => line.includes("set_config('app.bypass_identifier'"))).toBe(
					true,
				);
				expect(
					calls.some((line) => line.startsWith('tx:') && line.includes('INSERT INTO sessions')),
				).toBe(true);
				expect(
					calls.some((line) => line.startsWith('pool:') && line.includes('INSERT INTO sessions')),
				).toBe(false);
			},
			{ driver: 'pgsql' },
		);
	});
});

describe('CookieSessionStore boundaries', () => {
	function rowsSql(sessionRow: Record<string, unknown>, statements: string[] = []) {
		return {
			async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
				statements.push(`${query} ${JSON.stringify(params)}`);

				if (query.includes('FROM users')) {
					return [{ id: 41, name: 'Row', email: 'row@example.test', is_admin: false }] as T[];
				}

				if (query.includes('FROM sessions')) {
					return [{ expires_at: new Date(Date.now() + 60_000), ...sessionRow }] as T[];
				}

				return [] as T[];
			},
		};
	}

	async function resolveWith(sessionRow: Record<string, unknown>) {
		return await withPolicyPersistence(
			rowsSql(sessionRow),
			async ({ database, policy }) => {
				const store = new CookieSessionStore(database, policy, 'session-secret', {
					production: false,
					rls: false,
				});

				const cookie = store.cookieHeader({ id: 41, name: 'Row', email: '' }, 'sid').split(';')[0];

				return await new CookieSessionAuthManager(store).resolve(
					new Request('http://example.test/', { headers: { cookie: cookie ?? '' } }),
				);
			},
			{ driver: 'pgsql' },
		);
	}

	test('rejects session rows whose user_id is not a positive integer', async () => {
		const createdAt = new Date(Date.now() - 1_000);

		for (const user_id of [0, -3, 1.5, 'abc', null]) {
			expect(await resolveWith({ user_id, session_created_at: createdAt })).toBeNull();
		}

		expect(await resolveWith({ user_id: 41, session_created_at: createdAt })).toEqual({
			id: 41,
			role: 'member',
		});
	});

	test('parses a driver-supplied string created_at and fails closed when it is unparseable', async () => {
		expect(
			await resolveWith({
				user_id: 41,
				session_created_at: new Date(Date.now() - 1_000).toISOString(),
			}),
		).toEqual({ id: 41, role: 'member' });
		expect(await resolveWith({ user_id: 41, session_created_at: 'not a timestamp' })).toBeNull();
		expect(await resolveWith({ user_id: 41, session_created_at: null })).toBeNull();
		expect(await resolveWith({ user_id: 41 })).toBeNull();
	});

	test('production cookies always carry Secure', async () => {
		await withPolicyPersistence(
			rowsSql({}),
			async ({ database, policy }) => {
				const store = new CookieSessionStore(database, policy, 'session-secret', {
					production: true,
					rls: false,
				});

				const set = store.cookieHeader({ id: 1, name: 'A', email: 'a@example.test' }, 'sid');

				expect(set.endsWith('; Secure')).toBe(true);
				expect(set.match(/Secure/g)).toHaveLength(1);
				expect(store.clearCookieHeader()).toContain('Max-Age=0; Secure');

				const named = new CookieSessionStore(
					database,
					policy,
					'session-secret',
					{ production: true, rls: false },
					'Secure_session',
				);

				const invalid = new Request('https://example.test', {
					headers: { cookie: '__Host-Secure_session=sid.invalid' },
				});

				expect(named.sessionIdFromRequest(invalid)).toBeNull();
				const valid = named.cookieHeader({ id: 1, name: 'A', email: 'a@example.test' }, 'sid');

				expect(valid).toStartWith('__Host-Secure_session=');
				const pair = valid.split(';')[0] ?? '';

				expect(
					named.sessionIdFromRequest(
						new Request('https://example.test', {
							headers: { cookie: pair },
						}),
					),
				).toBe('sid');
				expect(
					named.sessionIdFromRequest(
						new Request('https://example.test', {
							headers: { cookie: pair.replace('__Host-', '') },
						}),
					),
				).toBeNull();
				expect(named.clearCookieHeader()).toBe(
					'__Host-Secure_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure',
				);
			},
			{ driver: 'pgsql' },
		);
	});

	test('destroyAllSessions deletes every session row for the user', async () => {
		const statements: string[] = [];

		await withPolicyPersistence(
			rowsSql({}, statements),
			async ({ database, policy }) => {
				const store = new CookieSessionStore(database, policy, 'session-secret', {
					production: false,
					rls: false,
				});

				await store.destroyAllSessions(41);
			},
			{ driver: 'pgsql' },
		);

		expect(
			statements.some((line) => /DELETE FROM sessions WHERE user_id = \S+ \[41\]$/.test(line)),
		).toBe(true);
	});

	test('refuses to build a manager without an explicit secret', async () => {
		await withPolicyPersistence(
			rowsSql({}),
			({ database, policy }) => {
				expect(() =>
					createCookieSessionAuthManager({
						selected: database,
						policy,
						secret: '',
						production: false,
						rls: false,
					}),
				).toThrow('An explicit session secret is required.');
			},
			{ driver: 'pgsql' },
		);
	});
});
