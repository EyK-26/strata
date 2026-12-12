import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQL } from 'bun';

import { createTransactionAcquisitionMetrics } from '../../src/core/database/acquisitionMetrics';
import type { RawPin, RawPool, Terminal } from '../../src/core/database/driverPorts';
import {
	createRawPostgresPool,
	createRawPostgresPoolFromNative,
} from '../../src/core/database/rawPostgres';
import {
	createRawSqlitePool,
	openRawSqlitePool,
	sqliteFilename,
} from '../../src/core/database/rawSqlite';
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

test('actual SQLite initialization enables foreign keys, snapshots codecs and supports real raw pin lifecycle', async () => {
	const pool = createRawSqlitePool({ driver: 'sqlite', filename: ':memory:' });

	let pin: RawPin | undefined;

	try {
		expect(await pool.execute({ text: 'PRAGMA foreign_keys', params: [] })).toEqual([
			{ foreign_keys: 1 },
		]);
		expect(pool.capabilities.isolatedDiscard).toBe(false);
		expect(pool.capabilities.cancellableCheckout).toBe(false);
		await pool.execute({ text: 'CREATE TABLE sample(value TEXT)', params: [] });
		const when = new Date('2026-11-10T12:34:56.000Z');

		await pool.execute({ text: 'INSERT INTO sample VALUES(?)', params: [when] });
		expect(await pool.execute({ text: 'SELECT value FROM sample', params: [] })).toEqual([
			{ value: when.toISOString() },
		]);
		const unsupported = await pool.checkout({ metrics: createTransactionAcquisitionMetrics() });

		assert.equal(unsupported.ok, false);
		expect(unsupported.disposition).toBe('not-acquired');
		const outcome = await pool.checkout();

		assert.equal(outcome.ok, true);
		pin = outcome.value;
		assert.throws(() => pool.close(), /Drain SQLite/);
		const result = await outcome.value.begin(async (tx) => {
			await tx.execute({ text: "INSERT INTO sample VALUES('rolled-back')", params: [] });

			return { finish: 'rollback', result: false };
		});

		expect(result.data).toBe('rolled-back');
		expect(await outcome.value.release()).toEqual({ ok: true });
		expect(await outcome.value.release()).toEqual({ ok: true });
		await assert.rejects(
			outcome.value.begin(async () => ({ finish: 'commit', result: 0 })),
			/no longer active/,
		);
		expect(await pool.execute({ text: 'SELECT value FROM sample', params: [] })).toEqual([
			{ value: when.toISOString() },
		]);
	} finally {
		await pin?.release();
		await pool.close();
	}
});

test('actual SQLite initialization rejects missing parent and discard quarantines its unique handle', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'strata-raw-init-'));

	try {
		assert.throws(() => sqliteFilename(' '), /not configured/);
		expect(sqliteFilename(':memory:')).toBe(':memory:');
		const failedOpen = openRawSqlitePool({
			driver: 'sqlite',
			filename: join(directory, 'missing', 'owned.sqlite'),
		});

		assert.equal(failedOpen.ok, false);
		expect(failedOpen.disposition).toBe('unknown');
		expect(failedOpen.error).toBeInstanceOf(Error);
		const invalidConfig = openRawSqlitePool({ driver: 'sqlite', filename: ' ' });

		assert.equal(invalidConfig.ok, false);
		expect(invalidConfig.disposition).toBe('not-acquired');
		const pool = createRawSqlitePool({
			driver: 'sqlite',
			filename: join(directory, 'owned.sqlite'),
		});

		try {
			const outcome = await pool.checkout();

			assert.equal(outcome.ok, true);
			const discarded = await outcome.value.discard();

			assert.equal(discarded.ok, false);
			expect(discarded.ownership).toBe('retained');
			expect(await outcome.value.release()).toBe(discarded);
			await assert.rejects(pool.execute({ text: 'SELECT 1', params: [] }), /quarantined/);
			const denied = await pool.checkout();

			assert.equal(denied.ok, false);
			expect(denied.disposition).toBe('not-acquired');
		} finally {
			await pool.close();
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('actual SQLite initialization observes close once and retains exact failed-close ownership', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'strata-sqlite-init-close-'));

	const descriptor = Object.getOwnPropertyDescriptor(Database.prototype, 'close');

	assert.ok(descriptor);
	const originalClose = Database.prototype.close;

	try {
		for (const failClose of [false, true]) {
			const corruptPath = join(
				directory,
				failClose ? 'failed-close.sqlite' : 'confirmed-close.sqlite',
			);

			await writeFile(corruptPath, 'This unique fixture is not a SQLite database.');
			const cleanupError = Object.freeze({ sqliteCleanup: 'owned close failure' });

			let closeCalls = 0;

			let captured: Database | undefined;

			Object.defineProperty(Database.prototype, 'close', {
				...descriptor,
				value(this: Database, ...args: Parameters<Database['close']>) {
					if (this.filename === corruptPath) {
						closeCalls++;
						captured = this;

						if (failClose) {
							throw cleanupError;
						}
					}

					return originalClose.apply(this, args);
				},
			});
			try {
				const outcome = openRawSqlitePool({ driver: 'sqlite', filename: corruptPath });

				assert.equal(outcome.ok, false);
				assert.equal(closeCalls, 1);
				assert.ok(captured, 'actual allocated handle must reach native close');
				expect(outcome.error).toBeInstanceOf(Error);
				expect(outcome.disposition).toBe(failClose ? 'unknown' : 'cleaned');

				if (failClose) {
					expect(outcome.cleanupErrors).toEqual([cleanupError]);
				} else {
					expect(outcome.cleanupErrors).toBeUndefined();
				}
			} finally {
				Object.defineProperty(Database.prototype, 'close', descriptor);

				// The injected failed close intentionally retains the actual unique handle.
				// Only the test's finally repairs that fixture using the original method.
				if (failClose && captured) {
					originalClose.call(captured);
				}
			}
		}
	} finally {
		Object.defineProperty(Database.prototype, 'close', descriptor);
		await rm(directory, { recursive: true, force: true });
	}
});

test('actual SQLite queued SQL rejection does not block the next admitted query', async () => {
	const pool = createRawSqlitePool({ driver: 'sqlite', filename: ':memory:' });

	const failed = pool.execute({
		text: 'SELECT missing_column FROM no_such_owned_table',
		params: [],
	});

	const following = pool.execute({ text: 'SELECT 17 AS value', params: [] });

	try {
		await assert.rejects(failed);
		assert.deepEqual(await following, [{ value: 17 }]);
	} finally {
		await Promise.allSettled([failed, following]);
		await pool.close();
	}
});

test('actual SQLite premature release quarantines an active logical slot and does not return it to the queue', async () => {
	const pool = createRawSqlitePool({ driver: 'sqlite', filename: ':memory:' });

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
		await assert.rejects(pool.execute({ text: 'SELECT 1', params: [] }), /quarantined/);
		const rejected = await pool.checkout();

		assert.equal(rejected.ok, false);
		assert.equal(rejected.disposition, 'not-acquired');
		release.resolve();
		assert.equal((await actual).data, 'unknown');
	} finally {
		release.resolve();
		await Promise.allSettled([actual]);
		await pool.close();
	}
});

test('SQLite legacy raw factory preserves initialization failure and composes actual failed cleanup', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'strata-sqlite-wrapper-close-'));

	const descriptor = Object.getOwnPropertyDescriptor(Database.prototype, 'close');

	assert.ok(descriptor);
	const originalClose = Database.prototype.close;

	try {
		for (const failClose of [false, true]) {
			const filename = join(directory, failClose ? 'retained.sqlite' : 'closed.sqlite');

			await writeFile(filename, 'This unique fixture is not SQLite.');
			const cleanupError = Object.freeze({ legacyWrapper: 'native close failure' });

			let captured: Database | undefined;

			let closeCalls = 0;

			Object.defineProperty(Database.prototype, 'close', {
				...descriptor,
				value(this: Database, ...args: Parameters<Database['close']>) {
					if (this.filename === filename) {
						closeCalls++;
						captured = this;

						if (failClose) {
							throw cleanupError;
						}
					}

					return originalClose.apply(this, args);
				},
			});
			try {
				assert.throws(
					() => createRawSqlitePool({ driver: 'sqlite', filename }),
					(error: unknown) => {
						assert.ok(error instanceof Error);

						if (failClose) {
							assert.ok(error instanceof AggregateError);
							assert.equal(error.errors.length, 2);
							assert.ok(error.errors[0] instanceof Error);
							assert.equal(error.errors[1], cleanupError);
						} else {
							assert.equal(error instanceof AggregateError, false);
						}

						return true;
					},
				);
				assert.equal(closeCalls, 1);
				assert.ok(captured);
			} finally {
				Object.defineProperty(Database.prototype, 'close', descriptor);

				if (failClose && captured) {
					originalClose.call(captured);
				}
			}
		}
	} finally {
		Object.defineProperty(Database.prototype, 'close', descriptor);
		await rm(directory, { recursive: true, force: true });
	}
});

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
