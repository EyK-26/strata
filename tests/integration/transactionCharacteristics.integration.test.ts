import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { classifyPostgresFailure, PersistenceError } from '@getstrata/core/database/errors';
import type { DatabaseSession, TransactionOptions } from '@getstrata/core/database/session';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { createApplication } from '@getstrata/core/runtime/application';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { createRawPostgresPoolFromNative } from '../../src/core/database/rawPostgres';
import { withBoundDatabase } from '../helpers/boundRepositoryHarness';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';

const modes = (database: Pick<DatabaseSession, 'execute'>) =>
	database.execute({
		text: `SELECT current_setting('transaction_isolation') AS isolation,
			current_setting('transaction_read_only') AS read_only`,
		params: [],
	});

test('native isolation and access modes do not leak to the next transaction', async () => {
	await withIsolatedPostgres(async (isolated) => {
		await withBoundDatabase(
			{ definition: { default: 'main', connections: { main: isolatedConnection(isolated, 1) } } },
			async (database) => {
				const defaults = await database.transaction(modes);

				for (const isolation of [
					'read uncommitted',
					'read committed',
					'repeatable read',
					'serializable',
				] as const) {
					for (const readOnly of [true, false]) {
						await database.transaction(
							async (root) => {
								expect(await modes(root)).toEqual([
									{ isolation, read_only: readOnly ? 'on' : 'off' },
								]);
								await root.transaction(async (child) => {
									expect(await modes(child)).toEqual([
										{ isolation, read_only: readOnly ? 'on' : 'off' },
									]);
								});
							},
							{ isolation, readOnly },
						);
						expect(await database.transaction(modes)).toEqual(defaults);
					}
				}

				await database.execute({
					text: 'CREATE TABLE readonly_probe (id INTEGER PRIMARY KEY)',
					params: [],
				});
				const failure: unknown = await database
					.transaction(
						(tx) => tx.execute({ text: 'INSERT INTO readonly_probe VALUES (1)', params: [] }),
						{ readOnly: true },
					)
					.catch((error: unknown) => error);

				expect(classifyPostgresFailure(failure)).toMatchObject({ sqlState: '25006' });
				expect(
					await database.execute({ text: 'SELECT id FROM readonly_probe', params: [] }),
				).toEqual([]);
				await database.transaction(
					(tx) => tx.execute({ text: 'INSERT INTO readonly_probe VALUES (2)', params: [] }),
					{ readOnly: false },
				);
				expect(
					await database.execute({ text: 'SELECT id FROM readonly_probe', params: [] }),
				).toEqual([{ id: 2 }]);
			},
		);
	}, 'tx_characteristics');
});

test('RLS policy SQL and its internal savepoint inherit root characteristics', async () => {
	const url = process.env.RLS_TEST_DATABASE_URL ?? process.env.APP_DATABASE_URL;

	assert.ok(url, 'A restricted PostgreSQL fixture URL is required.');
	await withBoundDatabase(
		{ definition: { default: 'main', connections: { main: { driver: 'pgsql', url, max: 1 } } } },
		async (_database, invoke) => {
			await invoke(
				(database, policy) =>
					database.transaction(
						(root) =>
							policy.run(root, { kind: 'tenant', tenantId: 7 }, async (child) => {
								expect(await modes(child)).toEqual([
									{ isolation: 'serializable', read_only: 'on' },
								]);
								expect(
									await child.execute({
										text: `SELECT current_setting('app.tenant_id') AS tenant,
											rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
										params: [],
									}),
								).toEqual([{ tenant: '7', rolsuper: false, rolbypassrls: false }]);
							}),
						{ isolation: 'serializable', readOnly: true },
					),
				{ kind: 'command', tenant: { id: 7 } },
			);
		},
	);
});

test('raw controls cannot commit or replace managed transactions', async () => {
	await withIsolatedPostgres(async (isolated) => {
		await withBoundDatabase(
			{ definition: { default: 'main', connections: { main: isolatedConnection(isolated) } } },
			async (database) => {
				await database.execute({ text: 'CREATE TABLE controlled (id INTEGER)', params: [] });
				for (const text of [
					'COMMIT',
					'-- leading comment\n END',
					'/* outer /* nested */ comment */ ROLLBACK',
					'ABORT',
					'BEGIN',
					'START TRANSACTION',
					'SAVEPOINT user_owned',
					'RELEASE SAVEPOINT strata_sp_1',
					'ROLLBACK TO SAVEPOINT strata_sp_1',
					"PREPARE TRANSACTION 'escaped'",
					'SELECT 1; COMMIT; SELECT 2',
					"SELECT 'a; COMMIT'; /* next */ COMMIT",
					'SET TRANSACTION READ WRITE',
					'SET LOCAL "transaction_read_only" = off',
					'SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE',
					'RESET ALL',
				]) {
					const rollback = new Error('rollback after refused raw control');

					await expect(
						database.transaction(async (tx) => {
							await tx.execute({ text: 'INSERT INTO controlled VALUES (1)', params: [] });
							await expect(tx.execute({ text, params: [] })).rejects.toThrow(
								'Raw transaction control',
							);
							throw rollback;
						}),
					).rejects.toBe(rollback);
					expect(await database.execute({ text: 'SELECT id FROM controlled', params: [] })).toEqual(
						[],
					);
				}

				await database.transaction(async (tx) => {
					expect(
						await tx.execute({
							text: `/* SAVEPOINT; /* COMMIT */ END */
							SELECT 'COMMIT; ROLLBACK' AS "END", $body$BEGIN; END$body$ AS literal,
								E'escaped\\\\quote; COMMIT' AS escaped`,
							params: [],
						}),
					).toEqual([
						{ END: 'COMMIT; ROLLBACK', literal: 'BEGIN; END', escaped: 'escaped\\quote; COMMIT' },
					]);
					await tx.transaction(async (child) => {
						await child.execute({ text: 'INSERT INTO controlled VALUES (2)', params: [] });
						child.requestRollback();
					});
					await tx.transaction((child) =>
						child.execute({ text: 'INSERT INTO controlled VALUES (3)', params: [] }),
					);
				});
				expect(await database.execute({ text: 'SELECT id FROM controlled', params: [] })).toEqual([
					{ id: 3 },
				]);
			},
		);
	}, 'tx_raw_controls');
});

test('transaction options snapshot and reject invalid inputs before admission', async () => {
	await withIsolatedPostgres(async (isolated) => {
		await withBoundDatabase(
			{ definition: { default: 'main', connections: { main: isolatedConnection(isolated, 1) } } },
			async (database) => {
				const options: { isolation: 'serializable'; readOnly: boolean } = {
					isolation: 'serializable',
					readOnly: true,
				};

				const pending = database.transaction(modes, options);

				options.readOnly = false;
				expect(await pending).toEqual([{ isolation: 'serializable', read_only: 'on' }]);
				let entered = false;

				const work = async () => {
					entered = true;
				};

				await expect(
					// @ts-expect-error Isolation accepts only PostgreSQL isolation names.
					database.transaction(work, { isolation: 'serializable; COMMIT' }),
				).rejects.toMatchObject({ code: 'DATABASE_CONFIG_INVALID' });
				await expect(
					// @ts-expect-error readOnly is a boolean, never a truthy string.
					database.transaction(work, { readOnly: 'true' }),
				).rejects.toMatchObject({ code: 'DATABASE_CONFIG_INVALID' });

				for (const invalid of [
					{
						get isolation() {
							throw new Error('Accessor must not be read');
						},
					},
				]) {
					// Simulate an untyped caller without an assertion that hides invalid input.
					await expect(
						Reflect.apply(database.transaction, database, [work, invalid]),
					).rejects.toMatchObject({ code: 'DATABASE_CONFIG_INVALID' });
				}

				expect(entered).toBe(false);
				const typed: TransactionOptions = { isolation: 'repeatable read', readOnly: true };

				expect(await database.transaction(modes, typed)).toEqual([
					{ isolation: 'repeatable read', read_only: 'on' },
				]);
			},
		);
	}, 'tx_option_snapshot');
});

test('native pre-COMMIT loss proves rollback after physical disposal', async () => {
	await withIsolatedPostgres(async (isolated) => {
		const control = new SQL({ ...postgresUrlOptions(isolated.url), max: 1 });

		const app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				default: 'main',
				connections: { main: isolatedConnection(isolated, 1) },
			}),
		});

		try {
			await app.start();
			await app.run(async (scope) => {
				const database = scope.resolve(DATABASE_SESSION_TOKEN);

				await database.execute({ text: 'CREATE TABLE interrupted (id INTEGER)', params: [] });
				let observed = false;

				const outcome: unknown = await database
					.transaction(async (tx) => {
						await tx.execute({ text: 'INSERT INTO interrupted VALUES (1)', params: [] });
						tx.afterCommit(() => {
							observed = true;
						});
						const [backend] = await tx.execute<{ pid: number }>({
							text: 'SELECT pg_backend_pid() AS pid',
							params: [],
						});

						assert.ok(backend);
						const [killed] = await control.unsafe('SELECT pg_terminate_backend($1) AS killed', [
							backend.pid,
						]);

						expect(killed?.killed).toBe(true);
						await tx.execute({ text: 'SELECT 1', params: [] });
					})
					.catch((error: unknown) => error);

				expect(outcome).toBeInstanceOf(PersistenceError);
				expect(outcome).toMatchObject({ data: 'rolled-back' });
				expect(observed).toBe(false);
				expect(await database.execute({ text: 'SELECT id FROM interrupted', params: [] })).toEqual(
					[],
				);
				await database.transaction((tx) =>
					tx.execute({ text: 'INSERT INTO interrupted VALUES (2)', params: [] }),
				);
			});
		} finally {
			expect((await app.stop()).successful).toBe(true);
			await control.close();
		}
	}, 'tx_connection_loss');
});

test('applied COMMIT with a lost acknowledgement stays unknown after rollback', async () => {
	await withIsolatedPostgres(async (isolated) => {
		const native = new SQL({ ...postgresUrlOptions(isolated.url), max: 1 });

		const control = new SQL({ ...postgresUrlOptions(isolated.url), max: 1 });

		const lost = new Error('COMMIT acknowledgement lost');

		const pool = createRawPostgresPoolFromNative({
			unsafe: (text, params) => native.unsafe(text, params),
			async reserve() {
				const connection = await native.reserve();

				return {
					async unsafe(text, params) {
						const rows = await connection.unsafe(text, params);

						if (text === 'COMMIT') {
							throw lost;
						}

						return rows;
					},
					release: () => connection.release(),
					close: (options) => connection.close(options),
				};
			},
			close: () => native.close(),
		});

		try {
			await control.unsafe('CREATE TABLE commit_ack (id INTEGER)');
			const checked = await pool.checkout();

			assert.ok(checked.ok);
			try {
				const outcome = await checked.value.begin(async (tx) => {
					await tx.execute({ text: 'INSERT INTO commit_ack VALUES (1)', params: [] });

					return { finish: 'commit', result: 'business completed' };
				});

				expect(outcome).toMatchObject({
					data: 'unknown',
					failure: { error: lost },
				});
				expect(outcome.phases).toContainEqual({
					phase: 'rollback',
					acknowledgement: 'confirmed-reply',
					failure: null,
				});
				expect(await control.unsafe('SELECT id FROM commit_ack')).toEqual([{ id: 1 }]);
			} finally {
				expect((await checked.value.discard()).ok).toBe(true);
			}
		} finally {
			await pool.close();
			await control.close();
		}
	}, 'tx_commit_ack');
});
