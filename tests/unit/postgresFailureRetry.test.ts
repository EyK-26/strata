import { expect, test } from 'bun:test';

import { classifyPostgresFailure, mapDatabaseError, PersistenceError } from '#core/database/errors';
import { runTransactionAttempts } from '#core/database/transactionAttempts';

const native = (errno: string) =>
	Object.assign(new Error('private SQL and credentials'), {
		code: 'ERR_POSTGRES_SERVER_ERROR',
		errno,
		detail: 'private row',
		constraint: 'private index',
	});

test('PostgreSQL classification handles alphanumeric states without exposing native details', () => {
	for (const [state, kind, transient] of [
		['23505', 'unique', false],
		['23503', 'foreign-key', false],
		['23502', 'not-null', false],
		['23514', 'check', false],
		['22021', 'invalid-character', false],
		['40001', 'serialization', true],
		['40P01', 'deadlock', true],
		['55P03', 'lock-not-available', true],
		['57014', 'cancelled', false],
		['08006', 'connection', true],
		['53300', 'connection', true],
		['57P01', 'connection', true],
		['XX000', 'other', false],
	] as const) {
		const failure = classifyPostgresFailure(native(state));

		expect(failure).toEqual({ kind, sqlState: state, transient });
		expect(Object.isFrozen(failure)).toBe(true);
		expect(JSON.stringify(failure)).not.toContain('private');
	}
});

test('native query cancellation is terminal even without a SQLSTATE', () => {
	const error = Object.assign(new Error('cancelled'), { code: 'ERR_POSTGRES_QUERY_CANCELLED' });

	expect(classifyPostgresFailure(error)).toMatchObject({ kind: 'cancelled', transient: false });
});

test('classification follows neutral wrappers, never arbitrary causes or cleanup aggregates', () => {
	const cause = native('40P01');

	const inner = mapDatabaseError(cause);

	const outer = new PersistenceError('DATABASE_TRANSACTION_FAILED', {
		data: 'rolled-back',
		cause: inner,
	});

	expect(classifyPostgresFailure(outer)?.kind).toBe('deadlock');
	expect(outer.cause).toBe(inner);
	expect(inner.cause).toBe(cause);
	expect(classifyPostgresFailure(new Error('domain', { cause }))).toBeNull();
	expect(classifyPostgresFailure(new AggregateError([cause], 'cleanup'))).toBeNull();
	Object.defineProperty(inner, 'cause', { value: outer });
	expect(classifyPostgresFailure(outer)).toBeNull();
});

test('only a conflict whose rollback is certain runs again', async () => {
	const connection = new PersistenceError('DATABASE_TRANSACTION_FAILED', {
		data: 'rolled-back',
		cause: { code: 'ERR_POSTGRES_CONNECTION_CLOSED' },
	});

	for (const error of [
		native('23505'),
		native('57014'),
		native('55P03'),
		connection,
		new Error('domain', { cause: native('40001') }),
		new AggregateError([native('40001')], 'cleanup'),
		new PersistenceError('DATABASE_TRANSACTION_UNKNOWN', {
			data: 'unknown',
			cause: native('40001'),
		}),
		new PersistenceError('DATABASE_TRANSACTION_FAILED', {
			data: 'committed',
			cause: native('40P01'),
		}),
		new PersistenceError('DATABASE_TRANSACTION_FAILED', { cause: native('40001') }),
		new PersistenceError('DATABASE_POST_COMMIT_FAILED', {
			data: 'committed',
			cause: native('40001'),
		}),
		new PersistenceError('DATABASE_TRANSACTION_FAILED', {
			data: 'rolled-back',
			cause: new PersistenceError('DATABASE_TRANSACTION_FAILED', {
				data: 'unknown',
				cause: native('40001'),
			}),
		}),
	]) {
		let attempts = 0;

		await expect(
			runTransactionAttempts(async () => {
				attempts++;
				throw error;
			}, 3),
		).rejects.toBe(error);
		expect(attempts).toBe(1);
	}
});

test('conflicts run again up to the given attempts and the last error is thrown as it is', async () => {
	const failures = [native('40001'), native('40P01'), native('40001')];

	let attempts = 0;

	await expect(
		runTransactionAttempts(async () => {
			throw failures[attempts++];
		}, 3),
	).rejects.toBe(failures[2]);
	expect(attempts).toBe(3);

	let count = 0;

	const value = await runTransactionAttempts(async () => {
		if (++count < 3) {
			throw native('40001');
		}

		return 'done';
	}, 3);

	expect(value).toBe('done');
	expect(count).toBe(3);
});

test('attempts must be a positive integer, checked before any work', async () => {
	let calls = 0;

	for (const attempts of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3' as never]) {
		await expect(
			runTransactionAttempts(async () => {
				calls++;
			}, attempts),
		).rejects.toThrow('positive integer');
	}

	expect(calls).toBe(0);
});
