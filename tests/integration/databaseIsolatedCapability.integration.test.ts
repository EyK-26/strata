import { expect, test } from 'bun:test';

import { createServiceToken } from '@getstrata/core/contracts/token';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { defineModel, field } from '@getstrata/core/database/model';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { DATABASE_MANAGER_TOKEN, DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { createApplication } from '@getstrata/core/runtime/application';
import { SQL } from 'bun';

import { assertOwnedSession, DATABASE_OWNERSHIP_TOKEN } from '../../src/core/database/ormInternal';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { bounded } from '../fixtures/applicationOwnershipSupport';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';

class IsolatedEntry extends defineModel({
	table: 'isolated_entries',
	fields: { id: field.number(), value: field.string() },
}) {
	static $fillable = ['id', 'value'] as const;
	static $timestamps = false;
}

test('Postgres isolated sessions share the registry and retain separate ownership', () =>
	withIsolatedPostgres(async (fixture) => {
		const token = createServiceToken<DatabaseSession>('private.operations');

		const app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				default: 'main',
				connections: {
					main: isolatedConnection(fixture, 1),
					operations: isolatedConnection(fixture, 1),
				},
				models: [IsolatedEntry],
				isolated: { connection: 'operations', token },
			}),
		});

		const control = new SQL(postgresUrlOptions(fixture.url));

		const pids: number[] = [];

		const saved: DatabaseSession[] = [];

		const rollback = new Error('ordinary transaction rollback');

		try {
			await app.start();
			await app.run(async (scope) => {
				const normal = scope.resolve(DATABASE_SESSION_TOKEN);

				const isolated = scope.resolve(token);

				const ownership = scope.resolve(DATABASE_OWNERSHIP_TOKEN);

				const mainIdentity = ownership.connections.main;

				const isolatedIdentity = ownership.connections.operations;

				if (!mainIdentity || !isolatedIdentity) {
					throw new Error('Missing configured identities');
				}

				saved.push(normal, isolated);
				expect(mainIdentity).toEqual({ driver: 'pgsql', max: 1 });
				expect(isolatedIdentity).toEqual({ driver: 'pgsql', max: 1 });
				expect(isolatedIdentity).not.toBe(mainIdentity);
				const mainOwner = { app: ownership.app, configuredPool: mainIdentity };

				const isolatedOwner = { app: ownership.app, configuredPool: isolatedIdentity };

				expect(() => assertOwnedSession(mainOwner, normal)).not.toThrow();
				expect(() => assertOwnedSession(isolatedOwner, isolated)).not.toThrow();
				expect(() => assertOwnedSession(mainOwner, isolated)).toThrow();
				expect(() => assertOwnedSession(isolatedOwner, normal)).toThrow();
				expect(() => normal.connection('operations')).toThrow();
				expect(() => scope.resolve(DATABASE_MANAGER_TOKEN).connection('operations')).toThrow();
				expect(() => isolated.connection('main')).toThrow();
				await normal.execute({
					text: 'CREATE TABLE isolated_entries(id INTEGER PRIMARY KEY,value TEXT NOT NULL)',
					params: [],
				});

				await expect(
					normal.transaction(async (tx) => {
						await tx.execute({
							text: "SELECT set_config('strata.isolation_probe','ordinary',TRUE)",
							params: [],
						});
						await tx.model(IsolatedEntry).create({ id: 1, value: 'rolled back' });
						const [main] = await tx.execute<{ pid: number }>({
							text: 'SELECT pg_backend_pid() AS pid',
							params: [],
						});

						if (!main) {
							throw new Error('Missing ordinary backend');
						}

						pids.push(main.pid);
						// The separate pool must remain available while the ordinary pool is pinned.
						await bounded(
							isolated.transaction(async (operations) => {
								const [other] = await operations.execute<{ pid: number; value: string | null }>({
									text: "SELECT pg_backend_pid() AS pid,current_setting('strata.isolation_probe',TRUE) AS value",
									params: [],
								});

								if (!other) {
									throw new Error('Missing isolated backend');
								}

								pids.push(other.pid);
								expect(other.pid).not.toBe(main.pid);
								expect(other.value).toBeNull();
								expect(() => assertOwnedSession(isolatedOwner, operations, true)).not.toThrow();
								expect(() => assertOwnedSession(mainOwner, operations, true)).toThrow();
								await operations.model(IsolatedEntry).create({ id: 2, value: 'committed' });
							}),
						);
						throw rollback;
					}),
				).rejects.toBe(rollback);

				for (const database of [normal, isolated]) {
					expect(await database.model(IsolatedEntry).find(1)).toBeNull();
					expect((await database.model(IsolatedEntry).findOrFail(2)).get('value')).toBe(
						'committed',
					);
					expect(await database.execute({ text: 'SELECT 19 AS value', params: [] })).toEqual([
						{ value: 19 },
					]);
				}
			});
			for (const database of saved) {
				await expect(database.execute({ text: 'SELECT 1', params: [] })).rejects.toThrow();
			}

			await app.run(async (scope) => {
				const next = scope.resolve(token);

				expect(next).not.toBe(saved[1]);
				expect((await next.model(IsolatedEntry).findOrFail(2)).get('value')).toBe('committed');
			});
		} finally {
			const stopped = await app.stop();

			expect(stopped.successful).toBe(true);
			expect(stopped.snapshot.retainedResources).toEqual([]);
			try {
				// Confirm that both real native sessions disappear after application cleanup.
				const deadline = Date.now() + 2000;

				let remaining = 0;

				do {
					const [row] = await control.unsafe(
						'SELECT COUNT(*)::int AS remaining FROM pg_stat_activity WHERE pid IN ($1,$2)',
						[pids[0] ?? -1, pids[1] ?? -1],
					);

					remaining = Number(row?.remaining);

					if (remaining === 0) {
						break;
					}

					await Bun.sleep(10);
				} while (Date.now() < deadline);

				expect(remaining).toBe(0);
			} finally {
				await control.close();
			}
		}
	}, 'isolated_capability'));
