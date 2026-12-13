import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import type { TransactionSession } from '@getstrata/core/database/session';
import type { LogContext } from '@getstrata/core/logging/logger';
import { createApplication } from '@getstrata/core/runtime/application';
import { AuthEvents } from '@getstrata/core/security/securityEvents';

import { recordAuthEventAfterCommit } from '../../src/bootstrap/auth/authEvents';
import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import { CookieSessionStore } from '../../src/bootstrap/web/session';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';

test('auth events follow real commits, rollback and session deletion outcomes', async () => {
	await withIsolatedPostgres(async (isolated) => {
		const app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				default: 'main',
				connections: { main: isolatedConnection(isolated) },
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
			const invoke = createPersistenceInvocation(app, 'main');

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
					const store = new CookieSessionStore(tx, policy, 'fixture-secret', {
						production: false,
						rls: false,
					});

					await store.destroy('committed', events);
					expect(recorded).toHaveLength(2);
				});
				expect(recorded).toHaveLength(3);
				await expect(
					database.transaction(async (tx) => {
						const store = new CookieSessionStore(tx, policy, 'fixture-secret', {
							production: false,
							rls: false,
						});

						await store.destroy('rolled-back', events);
						throw rollback;
					}),
				).rejects.toBe(rollback);
				const store = new CookieSessionStore(database, policy, 'fixture-secret', {
					production: false,
					rls: false,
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
}, 10_000);
