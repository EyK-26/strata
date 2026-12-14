import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { createApplication } from '@getstrata/core/runtime/application';

import { resolveDatabaseOptions } from '../../src/bootstrap/databaseCommands';
import { createNativePostgresPool } from '../../src/core/database/postgresNative';
import {
	createRawPostgresPool,
	createRawPostgresPoolFromNative,
} from '../../src/core/database/rawPostgres';
import { bounded } from '../fixtures/applicationOwnershipSupport';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

test('exhausted checkouts time out without admitting late SQL or leaking slots', () =>
	withIsolatedPostgres(async (database) => {
		const pool = createRawPostgresPool({
			driver: 'pgsql',
			url: database.url,
			max: 1,
			poolTimeout: 0.25,
			connectionTimeout: 2,
		});

		let held: Awaited<ReturnType<typeof pool.checkout>> | undefined;

		let attempt: ReturnType<typeof pool.checkout> | undefined;

		try {
			await pool.execute({ text: 'CREATE TABLE wait_effects(value INTEGER)', params: [] });
			held = await pool.checkout();
			assert.equal(held.ok, true);
			attempt = pool.checkout();
			const checkout = await bounded(attempt, 'exhausted checkout');

			assert.equal(checkout.ok, false);
			expect(checkout.error).toMatchObject({ name: 'DatabasePoolTimeoutError' });
			await expect(
				bounded(pool.execute({ text: 'INSERT INTO wait_effects VALUES(1)', params: [] })),
			).rejects.toMatchObject({ name: 'DatabasePoolTimeoutError' });
			expect(await held.value.release()).toEqual({ ok: true });

			// Late native reservations must be returned before this max=1 pool can recover.
			expect(
				await bounded(
					pool.execute({
						text: 'SELECT count(*)::integer AS count FROM wait_effects',
						params: [],
					}),
					'pool recovery',
				),
			).toEqual([{ count: 0 }]);
			for (let attempt = 0; attempt < 3; attempt++) {
				const next = await bounded(pool.checkout(), 'recovered slot');

				assert.equal(next.ok, true);
				expect(await next.value.release()).toEqual({ ok: true });
			}
		} finally {
			if (held?.ok) {
				await held.value.release();
			}

			const late = await attempt;

			if (late?.ok) {
				await late.value.release();
			}

			await pool.close();
		}
	}, 'pool_wait'));

test('a checkout deadline does not become an active PostgreSQL statement timeout', () =>
	withIsolatedPostgres(async (database) => {
		const native = createNativePostgresPool({ url: database.url, max: 1 });

		await native.unsafe('SELECT 1');
		const deadlines = new Set<() => void>();

		const admitted = Promise.withResolvers<void>();

		const unblock = Promise.withResolvers<void>();

		const pool = createRawPostgresPoolFromNative(
			{
				close: () => native.close(),
				unsafe: (text, params) => native.unsafe(text, params),
				async reserve(options) {
					const lease = await native.reserve(options);

					return {
						release: () => lease.release(),
						close: (options) => lease.close(options),
						async unsafe(text, params) {
							admitted.resolve();
							await unblock.promise;

							return await lease.unsafe(text, params);
						},
					};
				},
			},
			{
				poolTimeout: 0.02,
				scheduleDeadline(expire, ms) {
					expect(ms).toBe(20);
					deadlines.add(expire);

					return () => deadlines.delete(expire);
				},
			},
		);

		try {
			const pending = pool.execute({ text: 'SELECT 7 AS value', params: [] });

			expect(deadlines.size).toBe(1);
			await bounded(admitted.promise, 'reservation admission');
			expect(deadlines.size).toBe(0);
			unblock.resolve();
			const rows = await bounded(pending, 'admitted query');

			expect(rows).toHaveLength(1);
			expect(rows[0]).toEqual({ value: 7 });

			const next = await pool.execute({ text: 'SELECT 9 AS value', params: [] });

			expect(next).toHaveLength(1);
			expect(next[0]).toEqual({ value: 9 });
		} finally {
			unblock.resolve();
			await pool.close();
		}
	}, 'pool_query'));

test('nested execution waits are bounded while the outer transaction remains usable', () =>
	withIsolatedPostgres(async (database) => {
		const app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				default: 'main',
				connections: {
					main: { driver: 'pgsql', url: database.url, max: 1, poolTimeout: 0.1 },
				},
			}),
		});

		try {
			await app.start();
			await app.run(async (scope) => {
				const session = scope.resolve(DATABASE_SESSION_TOKEN);

				await session.execute({ text: 'SELECT 1', params: [] });
				await session.transaction(async (transaction) => {
					await transaction.execute({ text: 'SELECT 1', params: [] });
					const failure = await bounded(
						app.run((nested) =>
							nested.resolve(DATABASE_SESSION_TOKEN).execute({ text: 'SELECT 2', params: [] }),
						),
						'nested exhausted execution',
					).catch((error: unknown) => error);

					expect(failure).toMatchObject({
						code: 'DATABASE_OPERATION_FAILED',
						cause: { name: 'DatabasePoolTimeoutError' },
					});
					expect(await transaction.execute({ text: 'SELECT 3 AS value', params: [] })).toEqual([
						{ value: 3 },
					]);
				});
				expect(await session.execute({ text: 'SELECT 4 AS value', params: [] })).toEqual([
					{ value: 4 },
				]);
			});
		} finally {
			expect((await app.stop()).successful).toBe(true);
		}
	}, 'pool_nested'));

test('DB_POOL_MAX and DATABASE_POOL_TIMEOUT govern the actual framework pool', () =>
	withIsolatedPostgres(async (database) => {
		const settings = resolveDatabaseOptions(
			{
				DATABASE_URL: database.url,
				DB_POOL_MAX: '2',
				DB_POOL_IDLE_TIMEOUT: '0',
				DB_POOL_MAX_LIFETIME: '0',
				DB_CONNECTION_TIMEOUT: '2',
				DATABASE_POOL_TIMEOUT: '1',
			},
			{ driver: 'pgsql' },
		);

		const pool = createRawPostgresPool(settings);

		const held: Array<Awaited<ReturnType<typeof pool.checkout>>> = [];

		let attempt: ReturnType<typeof pool.checkout> | undefined;

		try {
			for (let index = 0; index < 2; index++) {
				const result = await bounded(pool.checkout(), 'configured pool slot');

				held.push(result);
				assert.equal(result.ok, true);
			}

			attempt = pool.checkout();
			const exhausted = await bounded(attempt, 'configured pool deadline');

			assert.equal(exhausted.ok, false);
			expect(exhausted.error).toMatchObject({ name: 'DatabasePoolTimeoutError' });
		} finally {
			for (const result of held) {
				if (result.ok) {
					await result.value.release();
				}
			}

			const late = await attempt;

			if (late?.ok) {
				await late.value.release();
			}

			await pool.close();
		}
	}, 'pool_settings'));
