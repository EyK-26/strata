import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { createDatabaseBindings } from '#core/database/bindings';
import type { TransactionSession } from '#core/database/session';
import type { LogContext } from '#core/logging/logger';
import { createApplication } from '#core/runtime/application';
import { AuthEvents } from '#core/security/securityEvents';

import { recordAuthEventAfterCommit } from '../../src/bootstrap/auth/authEvents';
import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import { CookieSessionAuthManager, CookieSessionStore } from '../../src/bootstrap/web/session';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';

test('auth events follow real commits, rollback and session deletion outcomes', async () => {
	await withIsolatedPostgres(async (isolated) => {
		const app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				main: isolatedConnection(isolated),
			}),
		});

		const recorded: LogContext[] = [];

		const events = new AuthEvents({
			info(_message, context) {
				if (context) {
					recorded.push(context);
				}
			},
			warn(_message, context) {
				if (context) {
					recorded.push(context);
				}
			},
		});

		await app.start();
		try {
			const invoke = createPersistenceInvocation(app);

			await invoke({ kind: 'command' }, async ({ database, policy }) => {
				await database.execute({
					text: 'CREATE TABLE sessions (id TEXT PRIMARY KEY)',
					params: [],
				});
				await database.execute({
					text: "INSERT INTO sessions VALUES ('committed'), ('rolled-back')",
					params: [],
				});
				recordAuthEventAfterCommit(database, events, 'logout', 'success', 'session');
				expect(recorded).toHaveLength(1);
				await database.transaction(async (tx) => {
					recordAuthEventAfterCommit(tx, events, 'login', 'success', 'password');
					expect(recorded).toHaveLength(1);
				});
				expect(recorded).toHaveLength(2);
				const rollback = new Error('rollback event');

				await expect(
					database.transaction(async (tx) => {
						recordAuthEventAfterCommit(tx, events, 'login', 'success', 'password');
						throw rollback;
					}),
				).rejects.toBe(rollback);
				expect(recorded).toHaveLength(2);
				await database.transaction(async (tx) => {
					const store = new CookieSessionStore({
						selected: tx,
						policy,
						secret: 'fixture-secret',
						production: false,
						workspaces: false,
					});

					await store.destroy('committed', events);
					expect(recorded).toHaveLength(2);
				});
				expect(recorded).toHaveLength(3);
				await expect(
					database.transaction(async (tx) => {
						const store = new CookieSessionStore({
							selected: tx,
							policy,
							secret: 'fixture-secret',
							production: false,
							workspaces: false,
						});

						await store.destroy('rolled-back', events);
						throw rollback;
					}),
				).rejects.toBe(rollback);
				const store = new CookieSessionStore({
					selected: database,
					policy,
					secret: 'fixture-secret',
					production: false,
					workspaces: false,
				});

				await store.destroy('missing', events);
				expect(recorded).toHaveLength(3);
				expect(
					await database.execute<{ id: string }>({
						text: 'SELECT id FROM sessions ORDER BY id',
						params: [],
					}),
				).toEqual([{ id: 'rolled-back' }]);
				let completed: TransactionSession | undefined;

				await database.transaction(async (tx) => {
					completed = tx;
				});
				assert.ok(completed);
				recordAuthEventAfterCommit(completed, events, 'logout', 'success', 'session');
				expect(recorded).toEqual([
					{ event: 'auth.logout', outcome: 'success', mechanism: 'session' },
					{ event: 'auth.login', outcome: 'success', mechanism: 'password' },
					{ event: 'auth.logout', outcome: 'success', mechanism: 'session' },
				]);
			});
		} finally {
			expect((await app.stop()).successful).toBe(true);
		}
	}, 'auth_event_boundary');
});

test('database sessions rotate, isolate devices and never renew past either deadline', async () => {
	await withIsolatedPostgres(async (isolated) => {
		const app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				main: isolatedConnection(isolated),
			}),
		});

		await app.start();
		try {
			const invoke = createPersistenceInvocation(app);

			await invoke({ kind: 'command' }, async ({ database, policy }) => {
				const sql = (text: string, ...params: unknown[]) => database.execute({ text, params });

				// The account-state columns, as the account-state migration adds them.
				await sql(
					'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, is_active BOOLEAN NOT NULL DEFAULT TRUE, auth_version INTEGER NOT NULL DEFAULT 0)',
				);
				await sql("INSERT INTO users VALUES (1, 'user@example.test'), (2, 'other@example.test')");
				await sql(`CREATE TABLE sessions (
					id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, user_agent TEXT, ip_address TEXT,
					last_active_at TIMESTAMPTZ, created_at TIMESTAMPTZ, expires_at TIMESTAMPTZ,
					auth_version INTEGER NOT NULL DEFAULT 0
				)`);

				const config = { production: true, workspaces: false };

				const make = (idleSeconds: number) =>
					new CookieSessionStore({
						selected: database,
						policy,
						secret: 'secret',
						...config,
						cookieName: 'sid',
						maxAgeSeconds: 7200,
						idleSeconds,
					});

				expect(() => make(0)).toThrow();
				expect(() => make(1.5)).toThrow();
				const store = make(600);

				const auth = new CookieSessionAuthManager(store);

				const user = {
					id: 1,
					name: 'User',
					email: 'user@example.test',
					is_active: true,
					auth_version: 0,
				};

				const browser = (cookie: string) =>
					new Request('https://example.test', { headers: { cookie: cookie.split(';')[0] ?? '' } });

				const named = new CookieSessionStore({
					selected: database,
					policy,
					secret: 'secret',
					...config,
					cookieName: 'SecureShop',
				});

				expect(named.cookieHeader('fixture')).toEndWith('; Secure');
				expect(named.clearCookieHeader()).toEndWith('; Secure');
				const first = await auth.signIn(user);

				expect(first.setCookie).toContain('HttpOnly; SameSite=Lax; Max-Age=7200; Secure');
				const old = browser(first.setCookie);

				// An id the column cannot hold fails the insert, which keeps the session it replaces.
				await expect(auth.signIn({ ...user, id: 2 ** 31 }, { request: old })).rejects.toThrow();
				expect((await store.read(old))?.id).toBe(1);

				const next = await auth.signIn(user, { request: old });

				expect(next.sessionId).not.toBe(first.sessionId);
				expect(await store.read(old)).toBeNull();
				const current = browser(next.setCookie);

				expect(store.sessionIdFromRequest(browser(`sid=${next.sessionId}.sig.extra`))).toBeNull();
				const second = await auth.signIn(user);

				const devices = await store.devices(1, current);

				expect(devices).toHaveLength(2);
				expect(JSON.stringify(devices)).not.toContain(next.sessionId);
				expect(JSON.stringify(devices)).not.toContain(second.sessionId);
				const device = devices.find((row) => !row.current);

				assert(device);
				expect(await store.revokeDevice(2, device.device)).toBe(false);
				expect(await store.revokeDevice(1, device.device)).toBe(true);
				expect(await store.read(browser(second.setCookie))).toBeNull();

				await sql("UPDATE sessions SET last_active_at = NOW() - INTERVAL '5 minutes'");
				expect((await store.read(current))?.id).toBe(1);
				expect(
					await sql("SELECT last_active_at > NOW() - INTERVAL '1 minute' AS fresh FROM sessions"),
				).toEqual([{ fresh: true }]);

				await sql("UPDATE sessions SET last_active_at = NOW() - INTERVAL '11 minutes'");
				expect(await store.read(current)).toBeNull();
				expect(await store.devices(1, current)).toEqual([]);

				await sql("UPDATE sessions SET last_active_at = NOW(), expires_at = NOW() - INTERVAL '1s'");
				expect(await store.read(current)).toBeNull();
				expect(await store.devices(1, current)).toEqual([]);
			});
		} finally {
			expect((await app.stop()).successful).toBe(true);
		}
	}, 'session_deadlines');
});
