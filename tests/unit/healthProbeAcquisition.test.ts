import { expect, test } from 'bun:test';

import {
	createRawPostgresPoolFromNative,
	type PostgresNativePool,
	type PostgresNativeReserved,
} from '../../src/core/database/rawPostgres';
import { bounded, deferred, pending } from '../fixtures/applicationOwnershipSupport';

function native(reserve: PostgresNativePool['reserve']): PostgresNativePool {
	return {
		reserve,
		async unsafe() {
			throw new Error('Unexpected root SQL');
		},
		async close() {},
	};
}

test('cancelled root acquisition releases a late native reservation without executing SQL', async () => {
	const arrived = deferred<PostgresNativeReserved>(),
		entered = deferred(),
		released = deferred();

	const controller = new AbortController();

	let queries = 0,
		releases = 0;

	const pool = createRawPostgresPoolFromNative(
		native(async () => {
			entered.resolve();

			return arrived.promise;
		}),
	);

	const reason = new Error('probe deadline');

	const running = pool.execute(
		{ text: 'SELECT forbidden', params: [] },
		{ signal: controller.signal },
	);

	void running.catch(() => {});
	try {
		await bounded(entered.promise);
		controller.abort(reason);
		await expect(bounded(running)).rejects.toBe(reason);
		arrived.resolve({
			async unsafe() {
				queries++;

				return [];
			},
			release() {
				releases++;
				released.resolve();
			},
			close() {
				throw new Error('Open pool must release the late reservation');
			},
		});
		await bounded(released.promise);
		expect([queries, releases]).toEqual([0, 1]);
	} finally {
		arrived.resolve({
			async unsafe() {
				return [];
			},
			release() {},
			close() {},
		});
		await pool.close();
	}
});

test('probe cancellation after native admission does not time out an executing query', async () => {
	const entered = deferred(),
		finish = deferred();

	const controller = new AbortController();

	let nativeSignal: AbortSignal | undefined;

	let releases = 0;

	const pool = createRawPostgresPoolFromNative(
		native(async (options) => {
			nativeSignal = options?.signal;

			return {
				async unsafe() {
					entered.resolve();
					await finish.promise;

					return [{ value: 7 }];
				},
				release() {
					releases++;
				},
				close() {
					throw new Error('Active query must not be discarded');
				},
			};
		}),
	);

	const running = pool.execute(
		{ text: 'SELECT active', params: [] },
		{ signal: controller.signal },
	);

	try {
		await bounded(entered.promise);
		controller.abort();
		await pending(running);
		expect(nativeSignal?.aborted).toBe(false);
		finish.resolve();
		expect(await bounded(running)).toEqual([{ value: 7 }]);
		expect(releases).toBe(1);
	} finally {
		finish.resolve();
		await running;
		await pool.close();
	}
});
