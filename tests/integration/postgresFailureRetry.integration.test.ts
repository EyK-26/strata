import { expect, test } from 'bun:test';

import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import {
	classifyPostgresFailure,
	isPostgresError,
	isUniqueConstraintError,
	mapDatabaseError,
	PersistenceError,
	retryTransient,
} from '@getstrata/core/database/errors';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { mapDatabaseHttpError } from '@getstrata/core/http/databaseError';
import { createApplication } from '@getstrata/core/runtime/application';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';

test('Bun PostgreSQL errors retain their native SQLSTATE and safe uniqueness contract', async () => {
	await withIsolatedPostgres(async (database) => {
		const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await sql.unsafe('CREATE TABLE failure_rows (id integer PRIMARY KEY, label text UNIQUE)');
			await sql.unsafe("INSERT INTO failure_rows VALUES (1, 'private-row-value')");
			let cause: unknown;

			try {
				await sql.unsafe("INSERT INTO failure_rows VALUES (2, 'private-row-value')");
			} catch (error) {
				cause = error;
			}
			expect(isPostgresError(cause)).toBe(true);
			expect(classifyPostgresFailure(cause)).toEqual({
				kind: 'unique',
				sqlState: '23505',
				transient: false,
			});
			expect(isUniqueConstraintError(cause)).toBe(true);
			const neutral = mapDatabaseError(cause);

			const http = mapDatabaseHttpError(neutral);

			expect(neutral.cause).toBe(cause);
			expect(http.cause).toBe(neutral);
			expect(http.status).toBe(409);
			expect(http.message).not.toContain('private-row-value');

			let deadlock: unknown;

			try {
				await sql.unsafe(
					"DO $body$ BEGIN RAISE EXCEPTION 'private native failure' USING ERRCODE = '40P01'; END; $body$",
				);
			} catch (error) {
				deadlock = error;
			}
			expect(classifyPostgresFailure(deadlock)).toEqual({
				kind: 'deadlock',
				sqlState: '40P01',
				transient: true,
			});
		} finally {
			await sql.close();
		}
	}, 'retry_error');
});

test('explicit idempotent retry resolves a real PostgreSQL serialization conflict', async () => {
	await withIsolatedPostgres(async (database) => {
		const sql = new SQL({ ...postgresUrlOptions(database.url), max: 3 });

		let snapshotReady!: () => void;

		let release!: () => void;

		const snapshot = new Promise<void>((resolve) => {
			snapshotReady = resolve;
		});

		const competitorFinished = new Promise<void>((resolve) => {
			release = resolve;
		});

		let pending: Promise<number> | undefined;

		try {
			await sql.unsafe('CREATE TABLE retry_rows (id integer PRIMARY KEY, value integer NOT NULL)');
			await sql.unsafe('INSERT INTO retry_rows VALUES (1, 0)');
			const failures: unknown[] = [];

			let attempts = 0;

			pending = retryTransient(
				async (attempt) => {
					attempts++;
					try {
						return await sql.begin('ISOLATION LEVEL SERIALIZABLE', async (transaction) => {
							await transaction.unsafe('SELECT value FROM retry_rows WHERE id = 1');

							if (attempt === 1) {
								snapshotReady();
								await competitorFinished;
							}

							const rows = await transaction.unsafe<Array<{ value: number }>>(
								'UPDATE retry_rows SET value = value + 1 WHERE id = 1 RETURNING value',
							);

							if (!rows[0]) {
								throw new Error('Expected the updated retry row.');
							}

							return rows[0].value;
						});
					} catch (error) {
						failures.push(error);
						throw error;
					}
				},
				{ idempotent: true, maxAttempts: 3, delayMs: 0 },
			);

			await Promise.race([
				snapshot,
				pending.then(() => {
					throw new Error('Transaction completed before taking its snapshot.');
				}),
			]);
			await sql.unsafe('UPDATE retry_rows SET value = value + 1 WHERE id = 1');
			release();
			expect(await pending).toBe(2);
			expect(attempts).toBe(2);
			expect(failures).toHaveLength(1);
			expect(classifyPostgresFailure(failures[0])?.sqlState).toBe('40001');
		} finally {
			release();
			await pending?.catch(() => {});
			await sql.close();
		}
	}, 'retry_conflict');
});

test('PostgreSQL deferred FK and unique errors prove rollback only at outer commit', async () => {
	await withIsolatedPostgres(async (database) => {
		const app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				default: 'main',
				connections: { main: isolatedConnection(database, 1) },
			}),
		});

		try {
			await app.start();
			await app.run(async (scope) => {
				const selected = scope.resolve(DATABASE_SESSION_TOKEN);

				await selected.execute({
					text: 'CREATE TABLE commit_parents (id INTEGER PRIMARY KEY)',
					params: [],
				});
				await selected.execute({
					text: `CREATE TABLE commit_children (
						id INTEGER PRIMARY KEY,
						parent_id INTEGER REFERENCES commit_parents DEFERRABLE INITIALLY DEFERRED,
						label TEXT UNIQUE DEFERRABLE INITIALLY DEFERRED
					)`,
					params: [],
				});
				await selected.execute({ text: 'INSERT INTO commit_parents VALUES (1)', params: [] });
				await selected.execute({
					text: "INSERT INTO commit_children VALUES (1, 1, 'reserved')",
					params: [],
				});

				let postCommit = 0;

				for (const [sqlState, parent, label] of [
					['23503', 999, 'new'],
					['23505', 1, 'reserved'],
				] as const) {
					let attempts = 0;

					const failure = await retryTransient(
						() => {
							attempts++;

							return selected.transaction(async (root) => {
								const nested = await root.transaction(async (child) => {
									await child.execute({
										text: 'INSERT INTO commit_children VALUES (2, $1, $2)',
										params: [parent, label],
									});
									child.afterCommit(() => {
										postCommit++;
									});

									return 'savepoint released';
								});

								expect(nested).toBe('savepoint released');

								return 'business finished';
							});
						},
						{ idempotent: true, delayMs: 0 },
					).catch((error: unknown) => error);

					expect(failure).toBeInstanceOf(PersistenceError);
					expect(failure).toMatchObject({
						code: 'DATABASE_TRANSACTION_FAILED',
						data: 'rolled-back',
						result: { ok: true, value: 'business finished' },
					});
					expect(classifyPostgresFailure(failure)).toMatchObject({ sqlState, transient: false });
					expect(attempts).toBe(1);
					expect(postCommit).toBe(0);
					expect(
						await selected.execute({ text: 'SELECT id FROM commit_children', params: [] }),
					).toEqual([{ id: 1 }]);
				}

				await selected.transaction((transaction) =>
					transaction.execute({
						text: "INSERT INTO commit_children VALUES (2, 1, 'valid')",
						params: [],
					}),
				);
				expect(
					await selected.execute({
						text: 'SELECT id FROM commit_children ORDER BY id',
						params: [],
					}),
				).toEqual([{ id: 1 }, { id: 2 }]);
			});
		} finally {
			expect((await app.stop()).successful).toBe(true);
		}
	}, 'deferred_constraint');
});
