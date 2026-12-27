import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import {
	createRawPostgresPoolFromNative,
	type PostgresNativeReserved,
	type PostgresNativeRows,
} from '../../src/core/database/rawPostgres';
import { pending } from '../fixtures/applicationOwnershipSupport';

const CLOSED = 'ERR_POSTGRES_CONNECTION_CLOSED';

type Deadline = { readonly ms: number; readonly expire: () => void };

/**
 * A pool over one connection that never answers the statements in `silent`. Closing it rejects
 * what waits on it and everything sent later, as Bun does. Deadlines run only when a test
 * expires them.
 */
function silentPool(silent: readonly string[]) {
	const deadlines = new Set<Deadline>();

	const waiting = new Set<(error: Error) => void>();

	const sent: string[] = [];

	const events: string[] = [];

	let closed = false;

	const refusal = () => Object.assign(new Error('Connection closed'), { code: CLOSED });

	const native: PostgresNativeReserved = {
		unsafe(text) {
			sent.push(text);
			const { promise, resolve, reject } = Promise.withResolvers<PostgresNativeRows>();

			if (closed) {
				reject(refusal());
			} else if (silent.includes(text)) {
				waiting.add(reject);
			} else {
				resolve(Object.assign([], { command: text.split(' ', 1)[0] }));
			}

			return Object.assign(promise, { cancel: () => events.push(`cancel ${text}`) });
		},
		release() {
			events.push('release');
		},
		close() {
			closed = true;
			events.push('close');

			for (const reject of waiting) {
				reject(refusal());
			}
		},
	};

	const pool = createRawPostgresPoolFromNative(
		{ unsafe: native.unsafe, reserve: async () => native, close() {} },
		{
			scheduleDeadline(expire, ms) {
				const deadline = { expire, ms };

				deadlines.add(deadline);

				return () => deadlines.delete(deadline);
			},
		},
	);

	return {
		pool,
		sent,
		events,
		deadlines,
		/** The one wait that is limited at this moment. */
		async limit() {
			await Bun.sleep(0);
			assert.equal(deadlines.size, 1);

			const [deadline] = deadlines;

			assert.ok(deadline);

			return deadline;
		},
	};
}

const statement = { text: 'SELECT slow', params: [] };

test('a statement that is not answered after its cancellation loses its connection', async () => {
	const { pool, events, deadlines, limit } = silentPool(['SELECT slow']);

	const request = new AbortController();

	const running = pool.execute(statement, { cancel: request.signal });

	void running.catch(() => {});
	await Bun.sleep(0);

	expect(deadlines.size).toBe(0);
	request.abort();
	const { ms, expire } = await limit();

	expect(ms).toBe(2_000);
	await pending(running);
	expire();
	await expect(running).rejects.toMatchObject({ code: CLOSED });

	expect(events).not.toContain('release');
	expect(pool.metrics?.snapshot().inflight).toBe(0);
	await pool.close();
});

test('a statement without a cancel signal may take any time', async () => {
	const { pool, deadlines } = silentPool(['SELECT slow']);

	const running = pool.execute(statement);

	void running.catch(() => {});
	await Bun.sleep(0);

	expect(deadlines.size).toBe(0);
	await pending(running);
	await pool.close();
});

test('an answered statement and answered control leave no limit behind', async () => {
	const { pool, events, deadlines } = silentPool([]);

	const checkout = await pool.checkout();

	assert.ok(checkout.ok);
	const terminal = await checkout.value.begin(async (tx) => {
		await tx.execute(statement, new AbortController().signal);

		return { finish: 'commit', result: 'saved' };
	});

	expect(terminal.data).toBe('committed');
	expect(await checkout.value.release()).toEqual({ ok: true });
	expect(deadlines.size).toBe(0);
	expect(events).toEqual(['release']);
	await pool.close();
});

test.each([
	['BEGIN', 5_000, 'commit', 'unknown', false],
	['ROLLBACK', 5_000, 'rollback', 'rolled-back', true],
	['COMMIT', 30_000, 'commit', 'unknown', true],
] as const)(
	'%s that is not answered in %d ms loses its connection',
	async (sql, wait, finish, data, entered) => {
		const { pool, sent, events, limit } = silentPool([sql]);

		const checkout = await pool.checkout();

		assert.ok(checkout.ok);
		let ran = false;

		const running = checkout.value.begin(async () => {
			ran = true;

			return { finish, result: 'value' };
		});

		const { ms, expire } = await limit();

		expect(ms).toBe(wait);
		await pending(running);
		expire();
		const terminal = await running;

		expect(ran).toBe(entered);
		// An interrupted COMMIT may have been applied; without one the lost connection rolled back.
		expect(terminal.data).toBe(data);
		expect(terminal.failure?.error).toMatchObject({ code: CLOSED });
		expect(sent.filter((text) => text === sql)).toHaveLength(1);

		expect((await checkout.value.discard()).ok).toBe(true);
		expect(events).not.toContain('release');
		expect(pool.metrics?.snapshot().inflight).toBe(0);
		await pool.close();
	},
);

test('a connection that cannot be closed either is reported by whoever holds it', async () => {
	const failure = new Error('close failed');

	const { promise, reject } = Promise.withResolvers<PostgresNativeRows>();

	let expire = () => {};

	const native: PostgresNativeReserved = {
		unsafe: () => promise,
		release() {},
		async close() {
			throw failure;
		},
	};

	const pool = createRawPostgresPoolFromNative(
		{ unsafe: native.unsafe, reserve: async () => native, close() {} },
		{
			scheduleDeadline(run) {
				expire = run;

				return () => {};
			},
		},
	);

	const checkout = await pool.checkout();

	assert.ok(checkout.ok);
	const running = checkout.value.begin(async () => ({ finish: 'commit', result: 1 }));

	expire();
	await Bun.sleep(0);
	reject(new Error('gone'));
	expect((await running).data).toBe('unknown');
	expect(await checkout.value.discard()).toEqual({
		ok: false,
		error: failure,
		ownership: 'unknown',
	});
	await pool.close();
});
