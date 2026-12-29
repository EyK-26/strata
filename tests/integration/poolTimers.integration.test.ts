/**
 * The idle and lifetime timers of a pool retire connections that nothing owns, and only those.
 * Bun runs the timers, so this needs a real server and real time.
 */
import { describe, expect, test } from 'bun:test';

import { createBunSqlPool } from '#core/database/postgresNative';

/** Longer than a timer of one second. */
const quietMs = 1600;

interface Backend {
	pid: number;
}

const pid = async (
	sql: { unsafe<T>(text: string): PromiseLike<T> },
	text = 'SELECT pg_backend_pid() AS pid',
) => {
	const [row] = await sql.unsafe<Backend[]>(text);

	expect(row?.pid).toBeNumber();

	return row?.pid;
};

async function withPool(
	timer: 'idle' | 'lifetime',
	work: (pool: ReturnType<typeof createBunSqlPool>) => Promise<void>,
) {
	const url = process.env.MIGRATION_DATABASE_URL;

	if (!url) {
		throw new Error('Pool timer tests need MIGRATION_DATABASE_URL.');
	}

	const pool = createBunSqlPool({
		url,
		max: 1,
		connectionTimeout: 4,
		idleTimeout: timer === 'idle' ? 1 : 30,
		maxLifetime: timer === 'lifetime' ? 1 : 3600,
	});

	try {
		await work(pool);
	} finally {
		await pool.close({ timeout: 0 });
	}
}

describe.concurrent.each(['idle', 'lifetime'] as const)('the %s timer of a pool', (timer) => {
	test('preserves a quiet open transaction', () =>
		withPool(timer, async (pool) => {
			await pool.begin(async (transaction) => {
				const before = await pid(transaction);

				await Bun.sleep(quietMs);
				expect(await pid(transaction)).toBe(before);
			});
			expect(await pool.unsafe('SELECT 1 AS recovered')).toEqual([{ recovered: 1 }]);
		}));

	test('preserves an explicitly reserved connection', () =>
		withPool(timer, async (pool) => {
			const reserved = await pool.reserve();

			try {
				const before = await pid(reserved);

				await Bun.sleep(quietMs);
				expect(await pid(reserved)).toBe(before);
			} finally {
				reserved.release();
			}
			expect(await pool.unsafe('SELECT 1 AS recovered')).toEqual([{ recovered: 1 }]);
		}));

	test('does not interrupt a statement in flight', () =>
		withPool(timer, async (pool) => {
			const before = await pid(pool);

			expect(await pid(pool, `SELECT pg_backend_pid() AS pid, pg_sleep(${quietMs / 1000})`)).toBe(
				before,
			);
			expect(await pool.unsafe('SELECT 1 AS recovered')).toEqual([{ recovered: 1 }]);
		}));

	test('retires a connection that nothing owns', () =>
		withPool(timer, async (pool) => {
			const before = await pid(pool);

			await Bun.sleep(quietMs);
			expect(await pid(pool)).not.toBe(before);
		}));
});
