import { expect, test } from 'bun:test';

import { resolveDatabaseOptions } from '../../src/bootstrap/databaseCommands';
import { createDatabaseBindings } from '../../src/core/database/bindings';
import {
	createRawPostgresPoolFromNative,
	type PostgresNativePool,
	type PostgresNativeReserved,
} from '../../src/core/database/rawPostgres';
import { bounded, deferred, pending } from '../fixtures/applicationOwnershipSupport';

function native(
	reserve: PostgresNativePool['reserve'],
	close: PostgresNativePool['close'] = async () => {},
): PostgresNativePool {
	return {
		reserve,
		close,
		async unsafe() {
			throw new Error('Framework SQL must acquire a connection before executing.');
		},
	};
}

function idleConnection(): PostgresNativeReserved {
	return {
		async unsafe() {
			return [];
		},
		release() {},
		close() {},
	};
}

for (const operation of ['checkout', 'execute'] as const) {
	test(`${operation}: deadline preserves ownership until late release is acknowledged`, async () => {
		const actual = deferred<PostgresNativeReserved>();

		const releasing = deferred(),
			release = deferred();

		let nativeSignal: AbortSignal | undefined;

		let executions = 0;

		let releases = 0;

		let closes = 0;

		const pool = createRawPostgresPoolFromNative(
			native(
				async (options) => {
					nativeSignal = options?.signal;

					return actual.promise;
				},
				async () => {
					closes++;
				},
			),
			{ poolTimeout: 0.01 },
		);

		try {
			if (operation === 'checkout') {
				const result = await bounded(pool.checkout(), 'checkout deadline');

				expect(result.ok).toBe(false);

				if (!result.ok) {
					expect(result.disposition).toBe('not-acquired');
					expect(result.error).toMatchObject({ name: 'DatabasePoolTimeoutError' });
				}
			} else {
				await expect(
					bounded(pool.execute({ text: 'INSERT forbidden', params: [] }), 'execute deadline'),
				).rejects.toMatchObject({ name: 'DatabasePoolTimeoutError' });
			}

			expect(nativeSignal?.aborted).toBe(true);
			actual.resolve({
				async unsafe() {
					executions++;

					return [];
				},
				async release() {
					releases++;
					releasing.resolve();
					await release.promise;
				},
				async close() {
					throw new Error('Late reservation should be released to an open pool');
				},
			});
			await bounded(releasing.promise, 'late reservation release');
			const closing = Promise.resolve(pool.close());

			await pending(closing);
			expect(pool.close()).toBe(closing);
			expect(executions).toBe(0);
			expect(releases).toBe(1);
			expect(closes).toBe(1);
			release.resolve();
			await bounded(closing, 'late release acknowledgement');
		} finally {
			release.resolve();
			actual.resolve(idleConnection());
			await pool.close();
		}
	});
}

test('caller cancellation releases late reservations without executing SQL', async () => {
	const actual = deferred<PostgresNativeReserved>();

	const reserved = deferred();

	const released = deferred();

	const controller = new AbortController();

	const reason = Object.freeze({ cancelled: 'exact caller reason' });

	const pool = createRawPostgresPoolFromNative(
		native(async () => {
			reserved.resolve();

			return actual.promise;
		}),
	);

	try {
		const waiting = pool.checkout({ signal: controller.signal });

		await bounded(reserved.promise, 'native reserve');
		controller.abort(reason);
		const result = await bounded(waiting, 'cancelled checkout');

		expect(result.ok).toBe(false);

		if (!result.ok) {
			expect(result.error).toBe(reason);
		}

		actual.resolve({
			async unsafe() {
				throw new Error('Abandoned reservation executed SQL');
			},
			release: () => released.resolve(),
			async close() {
				throw new Error('Unexpected discard');
			},
		});
		await bounded(released.promise, 'late cancelled reservation');
	} finally {
		actual.resolve(idleConnection());
		await pool.close();
	}
});

test('pool close cancels admission and waits for late physical discard', async () => {
	const actual = deferred<PostgresNativeReserved>();

	const reserved = deferred(),
		discarding = deferred(),
		discard = deferred();

	let releases = 0;

	const pool = createRawPostgresPoolFromNative(
		native(async () => {
			reserved.resolve();

			return actual.promise;
		}),
	);

	const waiting = pool.checkout();

	try {
		await bounded(reserved.promise, 'native reserve');
		const closing = Promise.resolve(pool.close());

		const result = await bounded(waiting, 'closed checkout');

		expect(result.ok).toBe(false);

		if (!result.ok) {
			expect(String(result.error)).toContain('pool is closed');
		}

		await pending(closing);
		actual.resolve({
			async unsafe() {
				throw new Error('Closed pool executed SQL');
			},
			release() {
				releases++;
			},
			async close(options) {
				expect(options).toEqual({ timeout: 0 });
				discarding.resolve();
				await discard.promise;
			},
		});
		await bounded(discarding.promise, 'late physical discard');
		await pending(closing);
		discard.resolve();
		await bounded(closing, 'discard acknowledgement');
		expect(releases).toBe(0);
	} finally {
		discard.resolve();
		actual.resolve(idleConnection());
		await pool.close();
	}
});

test('acquisition deadline never interrupts an already executing query', async () => {
	const entered = deferred(),
		finish = deferred();

	let released = 0;

	let nativeSignal: AbortSignal | undefined;

	const pool = createRawPostgresPoolFromNative(
		native(async (options) => {
			nativeSignal = options?.signal;

			return {
				async unsafe() {
					entered.resolve();
					await finish.promise;

					return [{ value: 42 }];
				},
				release() {
					released++;
				},
				async close() {
					throw new Error('Executing query was discarded');
				},
			};
		}),
		{ poolTimeout: 0.01 },
	);

	const running = pool.execute({ text: 'SELECT slow', params: [] });

	void running.catch(() => {});

	try {
		await bounded(entered.promise, 'query start');
		await Bun.sleep(30);
		await pending(running);
		expect(nativeSignal?.aborted).toBe(false);
		finish.resolve();
		expect(await bounded(running, 'query completion')).toEqual([{ value: 42 }]);
		expect(released).toBe(1);
	} finally {
		finish.resolve();
		await running;
		await pool.close();
	}
});

test('late cleanup and pool close failures preserve both causes', async () => {
	const actual = deferred<PostgresNativeReserved>();

	const releaseFailure = new Error('late release failed');

	const closeFailure = new Error('pool close failed');

	const released = deferred();

	let releases = 0;

	const pool = createRawPostgresPoolFromNative(
		native(
			async () => actual.promise,
			async () => {
				throw closeFailure;
			},
		),
		{ poolTimeout: 0.01 },
	);

	const result = await bounded(pool.checkout(), 'acquisition deadline');

	expect(result.ok).toBe(false);
	actual.resolve({
		async unsafe() {
			return [];
		},
		async release() {
			releases++;
			released.resolve();

			throw releaseFailure;
		},
		async close() {
			throw new Error('Disposal must not be retried after an unknown release');
		},
	});
	await bounded(released.promise, 'failed late release');
	const failure = await Promise.resolve(pool.close()).catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(AggregateError);
	expect((failure as AggregateError).errors).toEqual([closeFailure, releaseFailure]);
	expect(releases).toBe(1);
});

test('an original query failure and release failure are both retained', async () => {
	const queryFailure = new Error('query failed');

	const releaseFailure = new Error('release failed');

	const pool = createRawPostgresPoolFromNative(
		native(async () => ({
			async unsafe() {
				throw queryFailure;
			},
			async release() {
				throw releaseFailure;
			},
			async close() {},
		})),
	);

	try {
		const failure = await pool
			.execute({ text: 'SELECT broken', params: [] })
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(AggregateError);
		expect((failure as AggregateError).errors).toEqual([queryFailure, releaseFailure]);
	} finally {
		await pool.close();
	}
});

test('pool settings are validated and copied from the application environment', () => {
	const env = {
		DATABASE_URL: 'postgres://app@localhost/test',
		DB_POOL_MAX: '2',
		DB_POOL_IDLE_TIMEOUT: '0',
		DB_POOL_MAX_LIFETIME: '60',
		DB_CONNECTION_TIMEOUT: '3',
		DATABASE_POOL_TIMEOUT: '4',
	};

	const settings = resolveDatabaseOptions(env, { driver: 'pgsql' });

	env.DB_POOL_MAX = '9';
	expect(settings).toEqual({
		driver: 'pgsql',
		url: env.DATABASE_URL,
		max: 2,
		idleTimeout: 0,
		maxLifetime: 60,
		connectionTimeout: 3,
		poolTimeout: 4,
	});
	expect(Object.isFrozen(settings)).toBe(true);
	for (const [name, values] of Object.entries({
		DB_POOL_MAX: ['0', '-1', '1.5', '12junk'],
		DB_POOL_IDLE_TIMEOUT: ['-1', 'NaN'],
		DB_POOL_MAX_LIFETIME: ['-1', 'Infinity'],
		DB_CONNECTION_TIMEOUT: ['-1', '3junk'],
		DATABASE_POOL_TIMEOUT: ['0', '-1', '1.5', '2147484'],
	})) {
		for (const value of values) {
			expect(() => resolveDatabaseOptions({ ...env, [name]: value }, { driver: 'pgsql' })).toThrow(
				name,
			);
		}
	}

	for (const poolTimeout of [0, -1, NaN, Infinity, 2_147_484]) {
		expect(() =>
			createRawPostgresPoolFromNative(
				native(async () => {
					throw new Error('Invalid settings acquired a connection');
				}),
				{ poolTimeout },
			),
		).toThrow('poolTimeout');
		expect(() =>
			createDatabaseBindings({
				default: 'main',
				connections: { main: { driver: 'pgsql', url: env.DATABASE_URL, poolTimeout } },
			}),
		).toThrow();
	}
});

test('cancellation after checkout does not abort its admitted native connection', async () => {
	const controller = new AbortController();

	let nativeSignal: AbortSignal | undefined;

	let releases = 0;

	const pool = createRawPostgresPoolFromNative(
		native(async (options) => {
			nativeSignal = options?.signal;

			return {
				async unsafe(text) {
					return Object.assign([], { command: text });
				},
				release() {
					releases++;
				},
				async close() {
					throw new Error('Admitted connection was discarded');
				},
			};
		}),
	);

	try {
		const result = await pool.checkout({ signal: controller.signal });

		expect(result.ok).toBe(true);

		if (!result.ok) {
			throw result.error;
		}

		controller.abort(new Error('too late to cancel checkout'));
		expect(nativeSignal?.aborted).toBe(false);
		expect(await result.value.begin(async () => ({ finish: 'commit', result: 42 }))).toMatchObject({
			data: 'committed',
		});
		expect(await result.value.release()).toEqual({ ok: true });
		expect(releases).toBe(1);
	} finally {
		await pool.close();
	}
});

test('cancellation before the native task prevents admission altogether', async () => {
	const controller = new AbortController();

	let attempts = 0;

	const pool = createRawPostgresPoolFromNative(
		native(async () => {
			attempts++;

			return idleConnection();
		}),
	);

	try {
		const opening = pool.checkout({ signal: controller.signal });

		const reason = new Error('cancel before reserve');

		controller.abort(reason);
		expect(await opening).toMatchObject({ ok: false, error: reason });
		expect(attempts).toBe(0);
	} finally {
		await pool.close();
	}
});

test('native reservation rejection retains its exact opaque cause', async () => {
	const reason = Object.freeze({ native: 'connection refused' });

	const pool = createRawPostgresPoolFromNative(
		native(async () => {
			throw reason;
		}),
	);

	try {
		const result = await pool.checkout();

		expect(result.ok).toBe(false);

		if (!result.ok) {
			expect(result.error).toBe(reason);
		}

		await expect(pool.execute({ text: 'SELECT forbidden', params: [] })).rejects.toBe(reason);
	} finally {
		await pool.close();
	}
});
