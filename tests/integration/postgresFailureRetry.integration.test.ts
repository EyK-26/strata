import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { createDatabaseBindings } from '#core/database/bindings';
import {
	classifyPostgresFailure,
	isPostgresError,
	isUniqueConstraintError,
	mapDatabaseError,
	PersistenceError,
} from '#core/database/errors';
import { DB } from '#core/database/model';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { deferUntilCommit } from '#core/database/transactionSession';
import { mapDatabaseHttpError } from '#core/http/databaseError';
import { Job } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';
import { ResilientQueue } from '#core/queue/resilientQueue';
import { createApplication } from '#core/runtime/application';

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

test('DB.transaction runs a serialization conflict again, without the failed attempt effects', async () => {
	await withIsolatedPostgres(async (database) => {
		const app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				default: 'main',
				connections: { main: isolatedConnection(database, 2) },
			}),
		});

		const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		const jobs = new JobRegistry();

		const ran: number[] = [];

		class Record extends Job<{ attempt: number }> {
			override async handle({ attempt }: { attempt: number }) {
				ran.push(attempt);
			}
		}

		const record = new Record();

		jobs.register('test.record', () => record);
		jobs.track('test.record', record);

		try {
			await app.start();
			await sql.unsafe('CREATE TABLE retry_rows (id integer PRIMARY KEY, value integer NOT NULL)');
			await sql.unsafe('INSERT INTO retry_rows VALUES (1, 0)');
			await app.run(async (scope) => {
				const selected = scope.resolve(DATABASE_SESSION_TOKEN);

				const queue = new ResilientQueue(
					{
						recordFailure: async () => ({}) as never,
						recordRetryFailure: async () => ({}) as never,
						runAttempt: (_envelope, context, work) => work(context),
					},
					jobs,
					undefined,
					undefined,
					deferUntilCommit,
				);

				const committed: number[] = [];

				let attempts = 0;

				const value = await DB.run(selected, () =>
					DB.transaction(
						async (tx) => {
							const attempt = ++attempts;

							const read = async () =>
								(
									await tx.execute<{ value: number }>({
										text: 'SELECT value FROM retry_rows WHERE id = 1',
										params: [],
									})
								)[0]?.value;

							await read();
							tx.afterCommit(() => {
								committed.push(attempt);
							});
							await queue.dispatch(record, { attempt });

							if (attempt === 1) {
								await sql.unsafe('UPDATE retry_rows SET value = value + 1 WHERE id = 1');
							}

							await tx.execute({
								text: 'UPDATE retry_rows SET value = value + 1 WHERE id = 1',
								params: [],
							});

							return read();
						},
						{ isolation: 'serializable', attempts: 3 },
					),
				);

				expect(value).toBe(2);
				expect(attempts).toBe(2);
				expect(committed).toEqual([2]);
				expect(ran).toEqual([2]);

				await DB.run(selected, async () => {
					expect(await DB.transaction(async () => 'ran', { attempts: undefined })).toBe('ran');
				});

				await DB.run(selected, () =>
					DB.transaction(async () => {
						await expect(DB.transaction(async () => {}, { attempts: 2 })).rejects.toThrow(
							'outermost transaction',
						);
					}),
				);
			});
		} finally {
			await sql.close();
			await app.stop();
		}
	}, 'retry_conflict');
});

test.each(['a deadlock', 'a conflict found at COMMIT'])(
	'DB.transaction runs %s between two transactions again',
	async (failure) => {
		await withIsolatedPostgres(async (database) => {
			const app = createApplication({
				providers: [],
				services: createDatabaseBindings({
					default: 'main',
					connections: { main: isolatedConnection(database, 2) },
				}),
			});

			const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

			const met = Promise.withResolvers<void>();

			const committed: number[] = [];

			let runs = 0;

			/** Neither side goes on before both have done their first half. */
			async function meet() {
				if (++runs === 2) {
					met.resolve();
				}

				await met.promise;
			}

			const add = (id: number) => ({
				text: 'UPDATE pair_rows SET value = value + 1 WHERE id = $1',
				params: [id],
			});

			try {
				await app.start();
				await sql.unsafe('CREATE TABLE pair_rows (id integer PRIMARY KEY, value integer NOT NULL)');
				await sql.unsafe('INSERT INTO pair_rows VALUES (1, 0), (2, 0)');
				await app.run(async (scope) => {
					const selected = scope.resolve(DATABASE_SESSION_TOKEN);

					const side = (own: number, other: number) =>
						DB.run(selected, () =>
							DB.transaction(
								async (tx) => {
									tx.afterCommit(() => {
										committed.push(own);
									});

									if (failure === 'a deadlock') {
										await tx.execute(add(own));
										await meet();
										await tx.execute(add(other));

										return;
									}

									// Each side reads what the other writes: only COMMIT can tell.
									await tx.execute({ text: 'SELECT sum(value) FROM pair_rows', params: [] });
									await tx.execute(add(own));
									await meet();
								},
								{
									attempts: 4,
									...(failure === 'a deadlock' ? {} : { isolation: 'serializable' as const }),
								},
							),
						);

					await Promise.all([side(1, 2), side(2, 1)]);
				});
				expect(runs).toBe(3);
				expect(committed.toSorted()).toEqual([1, 2]);
				const both = failure === 'a deadlock' ? 2 : 1;

				expect([...(await sql`SELECT value FROM pair_rows ORDER BY id`)]).toEqual([
					{ value: both },
					{ value: both },
				]);
			} finally {
				await sql.close();
				await app.stop();
			}
		}, 'retry_pair');
	},
);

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

					const failure = await DB.run(selected, () =>
						DB.transaction(
							async (root) => {
								attempts++;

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
							},
							{ attempts: 3 },
						),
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
