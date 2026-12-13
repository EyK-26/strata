import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { SQL } from 'bun';

import { createTransactionAcquisitionMetrics } from '../../src/core/database/acquisitionMetrics';
import type { RawPool, Terminal } from '../../src/core/database/driverPorts';
import {
	createRawPostgresPool,
	createRawPostgresPoolFromNative,
} from '../../src/core/database/rawPostgres';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

/** Runs `work` on a raw PostgreSQL pool over a fresh database, closing the pool before the drop. */
function withRawPostgresPool(work: (pool: RawPool) => Promise<void>): Promise<void> {
	return withIsolatedPostgres(async (database) => {
		const pool = createRawPostgresPool({ driver: 'pgsql', url: database.url, max: 2 });

		try {
			await work(pool);
		} finally {
			await pool.close();
		}
	}, 'b3_raw');
}

const plain = <T>(rows: readonly T[]): T[] => [...rows];

function gate() {
	let resolve!: () => void;

	const promise = new Promise<void>((done) => {
		resolve = done;
	});

	return { promise, resolve };
}

test('actual PostgreSQL pool binds parameters and supports a real raw pin lifecycle', () =>
	withRawPostgresPool(async (pool) => {
		expect(pool.capabilities.isolatedDiscard).toBe(true);
		expect(pool.capabilities.cancellableCheckout).toBe(true);
		await pool.execute({ text: 'CREATE TABLE sample(value TIMESTAMPTZ)', params: [] });
		const when = new Date('2026-11-10T12:34:56.000Z');

		await pool.execute({ text: 'INSERT INTO sample VALUES($1)', params: [when] });
		expect(plain(await pool.execute({ text: 'SELECT value FROM sample', params: [] }))).toEqual([
			{ value: when },
		]);
		const metered = await pool.checkout({ metrics: createTransactionAcquisitionMetrics() });

		assert.equal(metered.ok, true);
		expect(await metered.value.release()).toEqual({ ok: true });
		const outcome = await pool.checkout();

		assert.equal(outcome.ok, true);
		const result = await outcome.value.begin(async (tx) => {
			await tx.execute({ text: "INSERT INTO sample VALUES('2000-01-01T00:00:00Z')", params: [] });

			return { finish: 'rollback', result: false };
		});

		expect(result.data).toBe('rolled-back');
		expect(await outcome.value.release()).toEqual({ ok: true });
		expect(await outcome.value.release()).toEqual({ ok: true });
		await assert.rejects(
			outcome.value.begin(async () => ({ finish: 'commit', result: 0 })),
			/no longer available/,
		);
		expect(plain(await pool.execute({ text: 'SELECT value FROM sample', params: [] }))).toEqual([
			{ value: when },
		]);
	}));

test('actual PostgreSQL discard closes its pinned connection and leaves the pool usable', () =>
	withRawPostgresPool(async (pool) => {
		const outcome = await pool.checkout();

		assert.equal(outcome.ok, true);
		const discarded = await outcome.value.discard();

		expect(discarded).toEqual({ ok: true });
		expect(await outcome.value.release()).toBe(discarded);
		await assert.rejects(
			outcome.value.begin(async () => ({ finish: 'commit', result: 0 })),
			/no longer available/,
		);
		expect(plain(await pool.execute({ text: 'SELECT 1 AS value', params: [] }))).toEqual([
			{ value: 1 },
		]);
		const next = await pool.checkout();

		assert.equal(next.ok, true);
		expect(await next.value.release()).toEqual({ ok: true });
	}));

test('actual PostgreSQL queued SQL rejection does not block the next admitted query', () =>
	withRawPostgresPool(async (pool) => {
		const failed = pool.execute({
			text: 'SELECT missing_column FROM no_such_owned_table',
			params: [],
		});

		const following = pool.execute({ text: 'SELECT 17 AS value', params: [] });

		try {
			await assert.rejects(failed);
			assert.deepEqual(plain(await following), [{ value: 17 }]);
		} finally {
			await Promise.allSettled([failed, following]);
		}
	}));

test('actual PostgreSQL premature release retains an active logical slot and does not return it to the pool', () =>
	withIsolatedPostgres(async (database) => {
		const native = new SQL({ url: database.url, max: 2 });

		const pool = createRawPostgresPoolFromNative(native);

		const entered = gate();

		const release = gate();

		let actual: Promise<Terminal<number>> | undefined;

		try {
			const opened = await pool.checkout();

			assert.equal(opened.ok, true);
			actual = opened.value.begin(async () => {
				entered.resolve();
				await release.promise;

				return { finish: 'commit', result: 1 };
			});
			void actual.then(
				() => entered.resolve(),
				() => entered.resolve(),
			);
			await entered.promise;
			const disposal = await opened.value.release();

			assert.equal(disposal.ok, false);
			assert.equal(disposal.ownership, 'retained');
			assert.strictEqual(await opened.value.discard(), disposal);
			release.resolve();
			assert.equal((await actual).data, 'committed');
			assert.strictEqual(await opened.value.release(), disposal);
			// The retained slot keeps its reservation, so the pool stays usable without it.
			expect(plain(await pool.execute({ text: 'SELECT 1 AS value', params: [] }))).toEqual([
				{ value: 1 },
			]);
		} finally {
			release.resolve();
			await Promise.allSettled([actual]);
			// A retained reservation is never handed back, so closing must not wait for it.
			await native.close({ timeout: 0 });
		}
	}, 'b3_raw'));

test('a metered PostgreSQL pin confirms a deferred constraint rejection at commit', () =>
	withRawPostgresPool(async (pool) => {
		await pool.execute({
			text: 'CREATE TABLE sample (id INTEGER UNIQUE DEFERRABLE INITIALLY DEFERRED)',
			params: [],
		});
		const pin = await pool.checkout({ metrics: createTransactionAcquisitionMetrics() });

		assert.equal(pin.ok, true);
		expect(pool.metrics?.snapshot().inflight).toBe(1);
		const terminal = await pin.value.begin(async (tx) => {
			await tx.execute({ text: 'INSERT INTO sample VALUES (1), (1)', params: [] });

			return { finish: 'commit', result: 1 };
		});

		expect(terminal.data).toBe('rolled-back');
		expect(terminal.phases.find((entry) => entry.phase === 'commit')).toMatchObject({
			acknowledgement: 'confirmed-reply',
			failure: { error: expect.any(SQL.PostgresError) },
		});
		expect(await pin.value.release()).toEqual({ ok: true });
		expect(pool.metrics?.snapshot().inflight).toBe(0);
		expect(plain(await pool.execute({ text: 'SELECT id FROM sample', params: [] }))).toEqual([]);
	}),
);

test('unverified commit errors stay unknown even after a rollback acknowledgement', async () => {
	const impostor = Object.assign(new Error('unverified constraint error'), {
		code: 'ERR_POSTGRES_SERVER_ERROR',
		errno: '23503',
	});

	for (const rejection of [
		impostor,
		new SQL.PostgresError('constructed PostgreSQL error', {
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno: '23505',
		}),
		new Error('socket disconnected before commit acknowledgement'),
		Object.assign(new Error('commit timed out'), { code: 'ERR_POSTGRES_CONNECTION_TIMEOUT' }),
	]) {
		const reserved = {
			async unsafe(sql: string) {
				if (sql === 'COMMIT') {
					throw rejection;
				}

				return Object.assign([], { command: sql });
			},
			release() {},
			close() {},
		};

		const pool = createRawPostgresPoolFromNative({
			unsafe: reserved.unsafe,
			reserve: async () => reserved,
			close() {},
		});

		try {
			const pin = await pool.checkout();

			assert.equal(pin.ok, true);
			const terminal = await pin.value.begin(async () => ({ finish: 'commit', result: 1 }));

			expect(terminal.data).toBe('unknown');
			expect(terminal.failure?.error).toBe(rejection);
			expect(terminal.phases.map(({ phase, acknowledgement }) => [phase, acknowledgement])).toEqual(
				[
					['begin', 'confirmed-reply'],
					['commit', 'unknown'],
					['rollback', 'confirmed-reply'],
				],
			);
			expect(await pin.value.release()).toEqual({ ok: true });
		} finally {
			await pool.close();
		}
	}
});
