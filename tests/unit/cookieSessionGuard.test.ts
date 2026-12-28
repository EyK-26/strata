import { describe, expect, test } from 'bun:test';

import {
	CookieSessionAuthManager,
	CookieSessionGuard,
	CookieSessionStore,
	createCookieSessionAuthManager,
	type SessionUser,
} from '#bootstrap/web/session';
import { UnauthorizedError } from '#core/errors/http';
import { runWithRequestMeta } from '#core/http/requestMetaContext';

import { withPolicyPersistence } from '../helpers/policyPersistence';

/** `users` carries the row the default loader reads; a test may overwrite its account state. */
function createFakeSql(user: SessionUser & { users?: Record<string, unknown> }) {
	const sessions = new Map<
		string,
		{
			userId: number;
			expiresAt: Date;
			userAgent: string | null;
			ipAddress: string | null;
			lastActiveAt: Date | null;
			authVersion: unknown;
		}
	>();

	let lastInsertExpires: unknown;

	return {
		sessions,
		lastInsertExpires: () => lastInsertExpires,
		async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
			if (query.includes('INSERT INTO sessions')) {
				const [id, userId, expires, userAgent, ipAddress, authVersion] = params as [
					string,
					number,
					Date | string,
					string | null | undefined,
					string | null | undefined,
					unknown,
				];

				lastInsertExpires = expires;
				sessions.set(id, {
					userId,
					expiresAt: new Date(expires),
					userAgent: userAgent ?? null,
					ipAddress: ipAddress ?? null,
					lastActiveAt: new Date(),
					authVersion,
				});

				return [] as T[];
			}

			if (query.includes('DELETE FROM sessions') && query.includes('user_id')) {
				const userId = Number(params[0]);

				const keepId = String(params[1]);

				for (const [id, session] of [...sessions.entries()]) {
					if (
						session.userId === userId &&
						(query.includes('AND id =') ? id === keepId : id !== keepId)
					) {
						sessions.delete(id);
					}
				}

				return [] as T[];
			}

			if (query.includes('DELETE FROM sessions')) {
				sessions.delete(String(params[0]));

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
						email: user.email,
						is_admin: user.is_admin ?? false,
						is_active: user.is_active,
						auth_version: user.auth_version,
						...(user.email_verified_at !== undefined
							? { email_verified_at: user.email_verified_at }
							: {}),
						...user.users,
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
						auth_version: session.authVersion,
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
			is_active: true,
			auth_version: 0,
			id: 9,
			name: 'Ada',
			email: 'ada@example.test',
			is_admin: true,
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(sql, async ({ database, policy }) => {
			const store = new CookieSessionStore({
				selected: database,
				policy,
				secret: 'session-secret',
				production: false,
				workspaces: false,
			});

			const auth = new CookieSessionAuthManager(store, (sessionUser) => ({
				isActive: true,
				authVersion: 0,
				id: sessionUser.id,
				role: sessionUser.is_admin ? 'admin' : 'member',
			}));

			const sessionId = await store.create(user);

			const cookie = store.cookieHeader(sessionId).split(';')[0] ?? '';

			expect(
				await auth.resolve(new Request('http://example.test/', { headers: { cookie } })),
			).toEqual({ isActive: true, authVersion: 0, id: 9, role: 'admin' });
			expect(cookie.startsWith('strata_session=')).toBe(true);
		});
	});

	test('uses the explicitly selected live SQL session without ambient resolution', async () => {
		const user: SessionUser = {
			is_active: true,
			auth_version: 0,
			id: 4,
			name: 'Member',
			email: 'member@example.test',
			is_admin: true,
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(sql, async ({ database, policy }) => {
			const store = new CookieSessionStore({
				selected: database,
				policy,
				secret: 'session-secret',
				production: false,
				workspaces: false,
			});

			const auth = createCookieSessionAuthManager({
				selected: database,
				policy,
				production: false,
				workspaces: false,
				secret: 'session-secret',
				cookieName: 'strata_session',
			});

			const sessionId = await store.create(user);

			const cookie = store.cookieHeader(sessionId).split(';')[0] ?? '';

			expect(
				await auth.resolve(new Request('http://example.test/', { headers: { cookie } })),
			).toEqual({ isActive: true, id: 4, authVersion: 0, role: 'admin' });
			expect(
				await new CookieSessionGuard(store).resolve(new Request('http://example.test/')),
			).toBeNull();
		});
	});

	test('signIn and signOut set cookies and destroy the session row', async () => {
		const user: SessionUser = {
			is_active: true,
			auth_version: 0,
			id: 8,
			name: 'Sam',
			email: 'sam@example.test',
			is_admin: false,
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(sql, async ({ database, policy }) => {
			const auth = createCookieSessionAuthManager({
				selected: database,
				policy,
				production: false,
				workspaces: false,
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

			expect(await auth.resolve(request)).toEqual({
				isActive: true,
				id: 8,
				authVersion: 0,
				role: 'member',
			});

			const signedOut = await auth.signOut(request);

			expect(signedOut.setCookie).toContain('Max-Age=0');
			expect(sql.sessions.has(signedIn.sessionId)).toBe(false);
			expect(await auth.resolve(request)).toBeNull();
		});
	});

	test('switching accounts retires exactly the presented browser session', async () => {
		const first = {
			id: 11,
			email: 'first@example.test',
			name: 'First',
			is_active: true,
			auth_version: 0,
		};

		const second = { ...first, id: 12, email: 'second@example.test' };

		const sql = createFakeSql(first);

		await withPolicyPersistence(sql, async ({ database, policy }) => {
			const store = new CookieSessionStore({
				selected: database,
				policy,
				secret: 'session-secret',
				production: false,
				workspaces: true,
			});

			const auth = new CookieSessionAuthManager(store);

			const current = await auth.signIn(first);

			const otherDevice = await auth.signIn(first);

			const cookie = current.setCookie.split(';')[0] ?? '';

			const next = await auth.signIn(second, {
				request: new Request('http://example.test/', { headers: { cookie } }),
			});

			expect(sql.sessions.has(current.sessionId)).toBe(false);
			expect(sql.sessions.get(otherDevice.sessionId)?.userId).toBe(first.id);
			expect(sql.sessions.get(next.sessionId)?.userId).toBe(second.id);
		});
	});

	test('signIn records the client address and user agent from the request context', async () => {
		const user: SessionUser = {
			is_active: true,
			auth_version: 0,
			id: 9,
			name: 'Ida',
			email: 'ida@example.test',
			is_admin: false,
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(sql, async ({ database, policy }) => {
			const auth = createCookieSessionAuthManager({
				selected: database,
				policy,
				production: false,
				workspaces: false,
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
		});
	});

	test('signInRedirect and signOutRedirect attach Set-Cookie', async () => {
		const user: SessionUser = {
			is_active: true,
			auth_version: 0,
			id: 3,
			name: 'Lee',
			email: 'lee@example.test',
			is_admin: true,
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(sql, async ({ database, policy }) => {
			const auth = createCookieSessionAuthManager({
				selected: database,
				policy,
				production: false,
				workspaces: false,
				secret: 'session-secret',
				cookieName: 'strata_session',
				mapUser: (sessionUser) => ({
					isActive: true,
					authVersion: 0,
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

			expect(await auth.resolve(request)).toEqual({
				isActive: true,
				authVersion: 0,
				id: 3,
				role: 'admin',
			});

			const logout = await auth.signOutRedirect(request, '/login');

			expect(logout.status).toBe(302);
			expect(logout.headers.get('location')).toBe('/login');
			expect(logout.headers.get('set-cookie') ?? '').toContain('Max-Age=0');
		});
	});

	test('signOut without a session cookie still clears the cookie header', async () => {
		const sql = createFakeSql({
			is_active: true,
			auth_version: 0,
			id: 1,
			name: 'Guest',
			email: 'guest@example.test',
		});

		await withPolicyPersistence(sql, async ({ database, policy }) => {
			const auth = createCookieSessionAuthManager({
				selected: database,
				policy,
				production: false,
				workspaces: false,
				secret: 'session-secret',
			});

			const result = await auth.signOut(new Request('http://example.test/'));

			expect(result.setCookie).toContain('Max-Age=0');
			expect(sql.sessions.size).toBe(0);
		});
	});

	test('create stores browser metadata and listForUser returns live sessions', async () => {
		const user: SessionUser = {
			is_active: true,
			auth_version: 0,
			id: 11,
			name: 'Meta',
			email: 'meta@example.test',
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(sql, async ({ database, policy }) => {
			const store = new CookieSessionStore({
				selected: database,
				policy,
				secret: 'session-secret',
				production: false,
				workspaces: false,
			});

			const sessionId = await store.create(user, {
				userAgent: 'StrataTest/1.0',
				ipAddress: '203.0.113.10',
			});

			const listed = await store.listForUser(11);

			expect(listed).toHaveLength(1);
			expect(listed[0]?.id).toBe(sessionId);
			expect(listed[0]?.user_agent).toBe('StrataTest/1.0');
			expect(listed[0]?.ip_address).toBe('203.0.113.10');
			expect(typeof sql.lastInsertExpires()).toBe('string');
			expect(String(sql.lastInsertExpires())).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		});
	});

	test('destroyOtherSessions keeps the current cookie row', async () => {
		const user: SessionUser = {
			is_active: true,
			auth_version: 0,
			id: 14,
			name: 'Keep',
			email: 'keep@example.test',
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(sql, async ({ database, policy }) => {
			const store = new CookieSessionStore({
				selected: database,
				policy,
				secret: 'session-secret',
				production: false,
				workspaces: false,
			});

			const keep = await store.create(user, { userAgent: 'ThisDevice/1.0' });

			const other = await store.create(user, { userAgent: 'OtherDevice/1.0' });

			await store.destroyOtherSessions(14, keep);
			expect(sql.sessions.has(keep)).toBe(true);
			expect(sql.sessions.has(other)).toBe(false);
			expect(await store.listForUser(14)).toHaveLength(1);
		});
	});

	test('the name of a session account is the stored name, or the address when it is blank', async () => {
		const user: SessionUser = {
			id: 21,
			name: 'Ada Lovelace',
			email: 'ada@example.test',
			is_active: true,
			auth_version: 0,
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(sql, async ({ database, policy }) => {
			const store = new CookieSessionStore({
				selected: database,
				policy,
				secret: 'session-secret',
				production: false,
				workspaces: false,
			});

			const cookie = store.cookieHeader(await store.create(user)).split(';')[0] ?? '';

			const read = () => store.read(new Request('http://example.test/', { headers: { cookie } }));

			expect((await read())?.name).toBe('Ada Lovelace');
			user.name = '  ';
			expect((await read())?.name).toBe('ada@example.test');
		});
	});

	test('refuses a session whose users row has no valid account state', async () => {
		// Missing values, then values of another type: each fails closed instead of admitting.
		const states: Record<string, unknown>[] = [
			{ is_active: undefined },
			{ auth_version: undefined },
			{ is_active: 'true' },
			{ is_active: 1 },
			{ is_active: null },
			{ auth_version: '0' },
			{ auth_version: -1 },
			{ auth_version: 1.5 },
			{ auth_version: null },
		];

		for (const state of states) {
			const user: SessionUser & { users?: Record<string, unknown> } = {
				id: 22,
				name: 'State',
				email: 'state@example.test',
				is_active: true,
				auth_version: 0,
			};

			const sql = createFakeSql(user);

			await withPolicyPersistence(sql, async ({ database, policy }) => {
				const store = new CookieSessionStore({
					selected: database,
					policy,
					secret: 'session-secret',
					production: false,
					workspaces: false,
				});

				const auth = new CookieSessionAuthManager(store);

				const cookie = store.cookieHeader(await store.create(user)).split(';')[0] ?? '';

				const request = () => new Request('http://example.test/', { headers: { cookie } });

				expect(await auth.resolve(request())).toEqual({
					isActive: true,
					id: 22,
					authVersion: 0,
					role: 'member',
				});
				user.users = state;
				expect(await auth.resolve(request())).toBeNull();
			});
		}
	});

	test('refuses a session issued under an earlier credential epoch', async () => {
		const user: SessionUser = {
			id: 23,
			name: 'Epoch',
			email: 'epoch@example.test',
			is_active: true,
			auth_version: 0,
		};

		const sql = createFakeSql(user);

		await withPolicyPersistence(sql, async ({ database, policy }) => {
			const store = new CookieSessionStore({
				selected: database,
				policy,
				secret: 'session-secret',
				production: false,
				workspaces: false,
			});

			const auth = new CookieSessionAuthManager(store);

			const sessionId = await store.create(user);

			const cookie = store.cookieHeader(sessionId).split(';')[0] ?? '';

			const request = () => new Request('http://example.test/', { headers: { cookie } });

			expect(await auth.resolve(request())).toEqual({
				isActive: true,
				id: 23,
				authVersion: 0,
				role: 'member',
			});
			user.auth_version = 1;
			expect(await auth.resolve(request())).toBeNull();
		});
	});

	test('refuses to create a session for an account without valid state', async () => {
		const states: Record<string, unknown>[] = [
			{ is_active: undefined },
			{ auth_version: undefined },
			{ is_active: 'true' },
			{ is_active: false },
			{ auth_version: '0' },
			{ auth_version: -1 },
		];

		const sql = createFakeSql({
			id: 24,
			name: 'Create',
			email: 'c@example.test',
			is_active: true,
			auth_version: 0,
		});

		await withPolicyPersistence(sql, async ({ database, policy }) => {
			const store = new CookieSessionStore({
				selected: database,
				policy,
				secret: 'session-secret',
				production: false,
				workspaces: false,
			});

			for (const state of states) {
				const user: SessionUser = {
					id: 24,
					name: 'Create',
					email: 'c@example.test',
					is_active: true,
					auth_version: 0,
				};

				Object.assign(user, state);
				await expect(store.create(user)).rejects.toThrow(UnauthorizedError);
			}

			expect(sql.sessions.size).toBe(0);
		});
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

		await withPolicyPersistence(pool, async ({ database, policy }) => {
			const user: SessionUser = {
				is_active: true,
				auth_version: 0,
				id: 31,
				name: 'Rls',
				email: 'rls@example.test',
			};

			const auth = createCookieSessionAuthManager({
				selected: database,
				policy,
				secret: 'session-secret',
				cookieName: 'strata_session',
				production: false,
				workspaces: true,
			});

			await auth.signIn(user);
			expect(calls).toContain('begin');
			expect(calls.some((line) => line.includes("set_config('app.account_identifier'"))).toBe(true);
			expect(
				calls.some((line) => line.startsWith('tx:') && line.includes('INSERT INTO sessions')),
			).toBe(true);
			expect(
				calls.some((line) => line.startsWith('pool:') && line.includes('INSERT INTO sessions')),
			).toBe(false);
		});
	});
});

describe('CookieSessionStore boundaries', () => {
	function rowsSql(sessionRow: Record<string, unknown>, statements: string[] = []) {
		return {
			async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
				statements.push(`${query} ${JSON.stringify(params)}`);

				if (query.includes('FROM users')) {
					return [
						{
							id: 41,
							name: 'Row',
							email: 'row@example.test',
							is_admin: false,
							is_active: true,
							auth_version: 0,
						},
					] as T[];
				}

				if (query.includes('FROM sessions')) {
					return [{ expires_at: new Date(Date.now() + 60_000), ...sessionRow }] as T[];
				}

				return [] as T[];
			},
		};
	}

	async function resolveWith(sessionRow: Record<string, unknown>) {
		return await withPolicyPersistence(rowsSql(sessionRow), async ({ database, policy }) => {
			const store = new CookieSessionStore({
				selected: database,
				policy,
				secret: 'session-secret',
				production: false,
				workspaces: false,
			});

			const cookie = store.cookieHeader('sid').split(';')[0];

			return await new CookieSessionAuthManager(store).resolve(
				new Request('http://example.test/', { headers: { cookie: cookie ?? '' } }),
			);
		});
	}

	test('rejects session rows whose user_id is not a positive integer', async () => {
		for (const user_id of [0, -3, 1.5, 'abc', null]) {
			expect(await resolveWith({ user_id, auth_version: 0 })).toBeNull();
		}

		expect(await resolveWith({ user_id: 41, auth_version: 0 })).toEqual({
			isActive: true,
			id: 41,
			authVersion: 0,
			role: 'member',
		});
	});

	test('a session whose account row is gone fails closed', async () => {
		const sql = {
			async unsafe<T>(query: string): Promise<T[]> {
				return (
					query.includes('FROM sessions')
						? [{ user_id: 41, auth_version: 0, expires_at: new Date(Date.now() + 60_000) }]
						: []
				) as T[];
			},
		};

		await withPolicyPersistence(sql, async ({ database, policy }) => {
			const store = new CookieSessionStore({
				selected: database,
				policy,
				secret: 'session-secret',
				production: false,
				workspaces: false,
			});

			const cookie = store.cookieHeader('sid').split(';')[0];

			expect(
				await new CookieSessionAuthManager(store).resolve(
					new Request('http://example.test/', { headers: { cookie: cookie ?? '' } }),
				),
			).toBeNull();
		});
	});

	test('a session row without the account epoch it was issued under fails closed', async () => {
		expect(await resolveWith({ user_id: 41, auth_version: 0 })).toEqual({
			isActive: true,
			id: 41,
			authVersion: 0,
			role: 'member',
		});

		for (const auth_version of [undefined, null, '0', -1, 0.5, 1]) {
			expect(await resolveWith({ user_id: 41, auth_version })).toBeNull();
		}
	});

	test('production cookies always carry Secure', async () => {
		await withPolicyPersistence(rowsSql({}), async ({ database, policy }) => {
			const store = new CookieSessionStore({
				selected: database,
				policy,
				secret: 'session-secret',
				production: true,
				workspaces: false,
			});

			const set = store.cookieHeader('sid');

			expect(set.endsWith('; Secure')).toBe(true);
			expect(set.match(/Secure/g)).toHaveLength(1);
			expect(store.clearCookieHeader()).toContain('Max-Age=0; Secure');

			const named = new CookieSessionStore({
				selected: database,
				policy,
				secret: 'session-secret',
				production: true,
				workspaces: false,
				cookieName: 'Secure_session',
			});

			const invalid = new Request('https://example.test', {
				headers: { cookie: '__Host-Secure_session=sid.invalid' },
			});

			expect(named.sessionIdFromRequest(invalid)).toBeNull();
			const valid = named.cookieHeader('sid');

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
		});
	});

	test('destroyAllSessions deletes every session row for the user', async () => {
		const statements: string[] = [];

		await withPolicyPersistence(rowsSql({}, statements), async ({ database, policy }) => {
			const store = new CookieSessionStore({
				selected: database,
				policy,
				secret: 'session-secret',
				production: false,
				workspaces: false,
			});

			await store.destroyAllSessions(41);
		});

		expect(
			statements.some((line) => /DELETE FROM sessions WHERE user_id = \S+ \[41\]$/.test(line)),
		).toBe(true);
	});

	test('refuses to build a manager without an explicit secret', async () => {
		await withPolicyPersistence(rowsSql({}), ({ database, policy }) => {
			expect(() =>
				createCookieSessionAuthManager({
					selected: database,
					policy,
					secret: '',
					production: false,
					workspaces: false,
				}),
			).toThrow('An explicit session secret is required.');
		});
	});
});

test('scoped session cookies preserve the absolute expiry and detect changes to the scope', async () => {
	await withPolicyPersistence(
		{
			async unsafe() {
				return [];
			},
		},
		async ({ database, policy }) => {
			const store = new CookieSessionStore({
				selected: database,
				policy,
				secret: 'session-secret',
				production: true,
				workspaces: false,
			});

			const user = {
				id: 1,
				name: 'Account',
				email: 'account@example.test',
				is_active: true,
				auth_version: 0,
			};

			const scope = { value: 'a'.repeat(64), expiresAt: Date.now() + 30_000 };

			const id = await store.create(user, { scope });

			const cookie = store.cookieHeader(id, { scope }).split(';')[0] ?? '';

			const request = (value: string) =>
				new Request('https://example.test', { headers: { cookie: value } });

			expect(store.sessionIdFromRequest(request(cookie))).toBe(id);
			expect(store.sessionScopeFromRequest(request(cookie))).toEqual(scope);
			expect(
				store.sessionIdFromRequest(request(cookie.replace(scope.value, 'b'.repeat(64)))),
			).toBeNull();
			expect(
				store.sessionIdFromRequest(
					request(cookie.replace(String(scope.expiresAt), String(scope.expiresAt + 1))),
				),
			).toBeNull();
			await expect(store.create(user, { scope: { ...scope, value: 'invalid' } })).rejects.toThrow(
				'Session scope requires',
			);
		},
	);
});
