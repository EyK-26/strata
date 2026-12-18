import { expect, test } from 'bun:test';

import {
	classifyPostgresFailure,
	mapDatabaseError,
	PersistenceError,
	retryTransient,
} from '@getstrata/core/database/errors';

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

test('a completed backoff retries exactly once against a live signal', async () => {
	const controller = new AbortController();

	const value = await retryTransient(
		(attempt) => {
			if (attempt === 1) {
				throw native('40001');
			}

			return attempt;
		},
		{ idempotent: true, delayMs: 1, signal: controller.signal },
	);

	expect(value).toBe(2);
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

test('idempotent transient retries are bounded and preserve final rejection identity', async () => {
	const failures = [native('40001'), native('40P01'), native('55P03')];

	const attempts: number[] = [];

	await expect(
		retryTransient(
			(attempt) => {
				attempts.push(attempt);
				throw failures[attempt - 1];
			},
			{ idempotent: true, delayMs: 0 },
		),
	).rejects.toBe(failures[2]);
	expect(attempts).toEqual([1, 2, 3]);

	let count = 0;

	const value = await retryTransient(
		() => {
			if (++count < 3) {
				throw native('40001');
			}

			return 'done';
		},
		{ idempotent: true, maxAttempts: 3, delayMs: 0 },
	);

	expect(value).toBe('done');
	expect(count).toBe(3);
});

test('permanent, cancelled and ambiguous operations are never replayed', async () => {
	const connection = { code: 'ERR_POSTGRES_CONNECTION_CLOSED' };

	for (const error of [
		native('23505'),
		native('57014'),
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
			retryTransient(
				() => {
					attempts++;
					throw error;
				},
				{ idempotent: true, delayMs: 0 },
			),
		).rejects.toBe(error);
		expect(attempts).toBe(1);
	}
});

test('connection failures retry only after a confirmed noncommit disposition', async () => {
	for (const data of ['not-started', 'rolled-back'] as const) {
		let attempts = 0;

		const error = new PersistenceError('DATABASE_TRANSACTION_FAILED', {
			data,
			cause: { code: 'ERR_POSTGRES_CONNECTION_CLOSED' },
		});

		await retryTransient(
			() => {
				if (++attempts === 1) {
					throw error;
				}
			},
			{ idempotent: true, delayMs: 0 },
		);
		expect(attempts).toBe(2);
	}
});

test('retry validation, option snapshots and cancellation happen without extra work', async () => {
	let calls = 0;

	const work = () => {
		calls++;
	};

	for (const options of [
		undefined,
		{},
		{ idempotent: false },
		{ idempotent: true, maxAttempts: 0 },
		{ idempotent: true, maxAttempts: 11 },
		{ idempotent: true, maxAttempts: 1.5 },
		{ idempotent: true, delayMs: -1 },
		{ idempotent: true, delayMs: 1001 },
		{ idempotent: true, delayMs: Number.NaN },
	]) {
		await expect(retryTransient(work, options as never)).rejects.toThrow(TypeError);
	}

	expect(calls).toBe(0);
	const options = { idempotent: true as const, maxAttempts: 3, delayMs: 0 };

	await retryTransient(() => {
		options.maxAttempts = 1;

		if (++calls < 3) {
			throw native('40001');
		}
	}, options);
	expect(calls).toBe(3);

	const controller = new AbortController();

	const reason = new Error('cancel retries');

	let attempts = 0;

	await expect(
		retryTransient(
			() => {
				attempts++;
				controller.abort(reason);
				throw native('40001');
			},
			{ idempotent: true, delayMs: 1000, signal: controller.signal },
		),
	).rejects.toBe(reason);
	expect(attempts).toBe(1);
	await expect(
		retryTransient(work, {
			idempotent: true,
			signal: controller.signal,
		}),
	).rejects.toBe(reason);
	expect(calls).toBe(3);

	const finished = new AbortController();

	await expect(
		retryTransient(
			() => {
				finished.abort(reason);

				return 'already completed';
			},
			{ idempotent: true, signal: finished.signal },
		),
	).resolves.toBe('already completed');
});
