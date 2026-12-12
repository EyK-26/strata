import { expect, test } from 'bun:test';

import {
	classifyPostgresFailure,
	isPostgresError,
	isUniqueConstraintError,
	mapDatabaseError,
	retryTransient,
} from '@getstrata/core/database/errors';
import { mapDatabaseHttpError } from '@getstrata/core/http/databaseError';
import { SQL } from 'bun';

import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

test('Bun PostgreSQL errors retain their native SQLSTATE and safe uniqueness contract', async () => {
	await withIsolatedPostgres(async (database) => {
		const sql = new SQL({ url: database.url, max: 1 });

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
		const sql = new SQL({ url: database.url, max: 3 });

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
