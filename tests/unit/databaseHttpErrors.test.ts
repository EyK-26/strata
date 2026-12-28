import { describe, expect, spyOn, test } from 'bun:test';

import { mapDatabaseError, PersistenceError, QueryInputError } from '#core/database/errors';
import {
	BadRequestError,
	ConflictError,
	ServiceUnavailableError,
	UnprocessableEntityError,
} from '#core/errors/http';
import { mapDatabaseHttpError, uniqueFieldError } from '#core/http/databaseError';
import { errorResponse } from '#core/http/response';
import { appLogger } from '#core/logging/logger';

describe('mapDatabaseHttpError', () => {
	test('returns existing http errors unchanged', () => {
		const original = new BadRequestError('already mapped');

		expect(mapDatabaseHttpError(original)).toBe(original);
	});

	test('maps unknown errors to a generic 500 without leaking the message', () => {
		expect(mapDatabaseHttpError(new Error('boom')).status).toBe(500);
		expect(mapDatabaseHttpError(new Error('boom')).message).toBe('Internal server error.');
		expect(mapDatabaseHttpError('plain failure').status).toBe(500);
		expect(mapDatabaseHttpError(null).message).toBe('Internal server error.');
		expect(mapDatabaseHttpError(123).message).toBe('Internal server error.');
	});

	test('maps driver codes that are not a SQLSTATE to a generic 500', () => {
		// Another driver's constraint code is not a SQLSTATE.
		const mapped = mapDatabaseHttpError({
			code: 'SQLITE_CONSTRAINT_UNIQUE',
			errno: 2067,
			message: 'UNIQUE constraint failed: users.email',
		});

		expect(mapped.status).toBe(500);
		expect(mapped.message).toBe('Internal server error.');
	});

	test('maps postgres unique violations to conflict errors', () => {
		const error = mapDatabaseHttpError({
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno: '23505',
			detail: 'Key (slug)=(acme) already exists.',
			constraint: 'organization_slug_key',
		});

		expect(error).toBeInstanceOf(ConflictError);
		expect(error.message).toBe('A record with these values already exists.');
		expect(error.message).not.toContain('acme');
		expect(error.details).toBeUndefined();
	});

	test('maps postgres foreign key violations to unprocessable entity errors', () => {
		const error = mapDatabaseHttpError({
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno: '23503',
			detail: 'Key (organization_id)=(999) is not present in table "organization".',
		});

		expect(error).toBeInstanceOf(UnprocessableEntityError);
	});

	test('maps postgres not-null violations to bad request errors', () => {
		const error = mapDatabaseHttpError({
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno: '23502',
			detail: 'null value in column "name" violates not-null constraint',
		});

		expect(error).toBeInstanceOf(BadRequestError);
	});

	test('maps check constraint violations to bad request errors', () => {
		const error = mapDatabaseHttpError({
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno: '23514',
			detail: 'Value violates a database constraint.',
			constraint: 'task_priority_check',
		});

		expect(error).toBeInstanceOf(BadRequestError);
		expect(error.message).toContain('database constraint');
	});

	test('maps a character the encoding cannot store (22021, such as U+0000) to a bad request', () => {
		const direct = mapDatabaseHttpError({
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno: '22021',
			message: 'invalid byte sequence for encoding "UTF8": 0x00',
		});

		expect(direct).toBeInstanceOf(BadRequestError);
		expect(direct.message).toBe('Value contains a character the database cannot store.');
		expect(direct.message).not.toContain('0x00');

		const inTransaction = mapDatabaseHttpError(
			new PersistenceError('DATABASE_TRANSACTION_FAILED', {
				data: 'rolled-back',
				cause: { code: 'ERR_POSTGRES_SERVER_ERROR', errno: '22021' },
			}),
		);

		expect(inTransaction).toBeInstanceOf(BadRequestError);
	});

	test('maps unknown postgres sql states with fallback metadata', () => {
		const error = mapDatabaseHttpError({
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno: 99999,
			message: 'Unexpected database failure.',
		});

		expect(error.status).toBe(500);
		expect(error.message).toBe('Internal server error.');
	});

	test('reads five-digit sql states from numeric errno values', () => {
		const error = mapDatabaseHttpError({
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno: 23505,
			detail: 'duplicate',
		});

		expect(error).toBeInstanceOf(ConflictError);
	});

	test('returns undefined sql state for non-postgres codes', () => {
		const error = mapDatabaseHttpError({
			code: 'ERR_POSTGRES_SERVER_ERROR',
			message: 'generic failure',
		});

		expect(error.status).toBe(500);
		expect(error.message).toBe('Internal server error.');
	});

	test('reads SQLSTATE from native errno values', () => {
		const error = mapDatabaseHttpError({
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno: '23503',
			detail: 'missing parent',
		});

		expect(error).toBeInstanceOf(UnprocessableEntityError);
	});

	test('ignores non-five-digit errno and code values', () => {
		const error = mapDatabaseHttpError({
			errno: 'ERR',
			code: 'ERR_POSTGRES',
			message: 'generic failure',
		});

		expect(error.status).toBe(500);
		expect(error.message).toBe('Internal server error.');
	});

	test('uses default postgres error messages when detail is missing', () => {
		const failure = (errno: string) =>
			mapDatabaseHttpError({
				code: 'ERR_POSTGRES_SERVER_ERROR',
				errno,
			});

		expect(failure('23505').message).toContain('already exists');
		expect(failure('23503').message).toBe('Operation conflicts with related records.');
		expect(failure('23502').message).toContain('Required field');
		expect(failure('23514').message).toContain('database constraint');
		expect(failure('99999').message).toBe('Internal server error.');
	});
});

test('ambiguous foreign-key failures never claim every failure is a missing parent', () => {
	for (const error of [
		{
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno: '23503',
			detail: 'Key is still referenced from table "order_items".',
		},
		{
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno: '23503',
			detail: 'Key is not present in table "products".',
		},
	]) {
		const mapped = mapDatabaseHttpError(error);

		expect(mapped.status).toBe(422);
		expect(mapped.message).toBe('Operation conflicts with related records.');
		expect(mapped.message).not.toContain('order_items');
		expect(mapped.message).not.toContain('products');
	}
});

test('direct terminal constraints retain safe transport status without rewriting unknown durability', () => {
	const native = {
		code: 'ERR_POSTGRES_SERVER_ERROR',
		errno: '23505',
		detail: 'private record value',
	};

	const failure = new PersistenceError('DATABASE_TRANSACTION_UNKNOWN', {
		cause: native,
		data: 'unknown',
	});

	const mapped = mapDatabaseHttpError(failure);

	expect(mapped.status).toBe(409);
	expect(mapped.message).not.toContain('private');
	expect(failure.data).toBe('unknown');
	expect(failure.cause).toBe(native);
	expect(
		mapDatabaseHttpError(new PersistenceError('DATABASE_TRANSACTION_UNKNOWN', { data: 'unknown' }))
			.status,
	).toBe(500);
	expect(
		mapDatabaseHttpError(
			new PersistenceError('DATABASE_TRANSACTION_UNKNOWN', {
				data: 'unknown',
				cause: new AggregateError([native], 'cleanup'),
			}),
		).status,
	).toBe(500);
	expect(
		mapDatabaseHttpError(
			new PersistenceError('DATABASE_TRANSACTION_FAILED', {
				data: 'unknown',
				cause: new Error('wrapper', { cause: native }),
			}),
		).status,
	).toBe(500);
	expect(
		mapDatabaseHttpError(
			new PersistenceError('DATABASE_TRANSACTION_FAILED', { data: 'committed', cause: native }),
		).status,
	).toBe(500);
});

test('safe database input failures preserve their private cause', () => {
	for (const input of [
		new QueryInputError('private value'),
		...['22001', '22003', '22007', '22008', '22025', '22P02', '22P05'].map((errno) => ({
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno,
			message: 'private value',
		})),
	]) {
		const error = mapDatabaseHttpError(input);

		expect(error.status).toBe(400);
		expect(error.cause).toBe(input);
		expect(error.message).not.toContain('private value');
	}

	const divideByZero = mapDatabaseHttpError({ code: 'ERR_POSTGRES_SERVER_ERROR', errno: '22012' });

	expect(divideByZero.status).toBe(500);
	expect(divideByZero.message).toBe('Internal server error.');
});

test('confirmed commits retain the do-not-retry receipt in the HTTP error', () => {
	const observer = new Error('private observer failure');

	const committed = new PersistenceError('DATABASE_POST_COMMIT_FAILED', {
		data: 'committed',
		cause: observer,
	});

	const mapped = mapDatabaseHttpError(committed);

	expect(mapped.status).toBe(500);
	expect(mapped.message).toBe('Database work failed after commit.');
	expect(mapped.code).toBe('write_committed');
	expect(mapped.details).toEqual({
		data: 'committed',
		retryable: false,
	});
	expect(mapped.cause).toBe(committed);

	const unconfirmed = new PersistenceError('DATABASE_POST_COMMIT_FAILED', { cause: observer });

	const unconfirmedHttp = mapDatabaseHttpError(unconfirmed);

	expect(unconfirmedHttp.status).toBe(500);
	expect(unconfirmedHttp.message).toBe('Database work failed after commit.');
	expect(unconfirmedHttp.details).toBeUndefined();
	expect(unconfirmedHttp.cause).toBe(unconfirmed);
});

test('rollback-only failures map to conflict while retaining the persistence cause', () => {
	const persisted = new PersistenceError('DATABASE_TRANSACTION_ROLLBACK_ONLY', {
		data: 'rolled-back',
		cause: new Error('private record value'),
	});

	const mapped = mapDatabaseHttpError(persisted);

	expect(mapped.status).toBe(409);
	expect(mapped.message).toBe('Transaction rolled back after a failed database operation.');
	expect(mapped.details).toBeUndefined();
	expect(mapped.cause).toBe(persisted);
});

test('database unavailability maps a native connection failure to 503', () => {
	const native = { code: 'ERR_POSTGRES_SERVER_ERROR', errno: '08006', message: 'private host' };

	const result = mapDatabaseHttpError(native);

	expect(result.status).toBe(503);
	expect(result.message).toBe('Database is temporarily unavailable.');
	expect(result.cause).toBe(native);
});

test('a lost connection answers 503 without Retry-After: its statement may have been stored', () => {
	const cause = { code: 'ERR_POSTGRES_CONNECTION_CLOSED', message: 'connection closed' };

	const statement = new PersistenceError('DATABASE_UNAVAILABLE', { cause });

	// The statement and the ROLLBACK after it lose the same connection.
	const transaction = new PersistenceError('DATABASE_TRANSACTION_FAILED', {
		data: 'rolled-back',
		cause: new AggregateError([statement, cause]),
	});

	// A savepoint cannot tell what became of its work; the transaction around it can.
	const nested = new PersistenceError('DATABASE_TRANSACTION_FAILED', {
		data: 'rolled-back',
		cause: new AggregateError([
			new PersistenceError('DATABASE_TRANSACTION_UNKNOWN', {
				data: 'unknown',
				cause: new AggregateError([statement, cause]),
			}),
			cause,
		]),
	});

	for (const failure of [
		cause,
		statement,
		new PersistenceError('DATABASE_TRANSACTION_FAILED', { data: 'rolled-back', cause }),
		new PersistenceError('DATABASE_TRANSACTION_ROLLBACK_ONLY', {
			data: 'rolled-back',
			cause: statement,
		}),
		transaction,
		nested,
		new AggregateError([transaction, statement]),
	]) {
		const response = errorResponse(failure, undefined, false);

		expect(response.status).toBe(503);
		expect(response.headers.has('retry-after')).toBe(false);
	}
});

test.each(['not-started', 'rolled-back'] as const)(
	'a full connection pool answers 503 when the transaction is %s',
	(data) => {
		const cause = { code: 'ERR_POSTGRES_POOL_TIMEOUT', message: 'pool timed out' };

		for (const failure of [
			cause,
			new PersistenceError('DATABASE_TRANSACTION_FAILED', { data, cause }),
		]) {
			const result = mapDatabaseHttpError(failure);

			expect(result).toBeInstanceOf(ServiceUnavailableError);
			expect(result.message).toBe('Database is temporarily unavailable.');
			expect(errorResponse(failure, undefined, false).headers.get('retry-after')).toBe('1');
		}
	},
);

test('several failures answer 503 only when each of them missed the database', () => {
	const wait = { code: 'ERR_POSTGRES_POOL_TIMEOUT', message: 'pool timed out' };

	const statement = new PersistenceError('DATABASE_TRANSACTION_FAILED', {
		data: 'not-started',
		cause: wait,
	});

	const together = new AggregateError([statement, wait, wait]);

	for (const failure of [together, new AggregateError([statement, together])]) {
		const result = mapDatabaseHttpError(failure);

		expect(result).toBeInstanceOf(ServiceUnavailableError);
		expect(result.cause).toBe(failure);
	}

	const lost = { code: 'ERR_POSTGRES_CONNECTION_CLOSED', message: 'connection closed' };

	const rejected = { code: 'ERR_POSTGRES_AUTHENTICATION_FAILED', errno: '28P01' };

	for (const failure of [lost, rejected]) {
		const result = mapDatabaseHttpError(new AggregateError([statement, failure]));

		expect(result.status).toBe(503);
		expect(result).not.toBeInstanceOf(ServiceUnavailableError);
	}

	for (const failures of [
		[],
		[statement, new Error('other')],
		[lost, new PersistenceError('DATABASE_TRANSACTION_UNKNOWN', { data: 'unknown', cause: lost })],
		[lost, new PersistenceError('DATABASE_TRANSACTION_FAILED', { data: 'committed', cause: lost })],
		[lost, new PersistenceError('DATABASE_POST_COMMIT_FAILED', { cause: lost })],
	]) {
		expect(mapDatabaseHttpError(new AggregateError(failures)).status).toBe(500);
	}

	const unreadable = Object.assign(new AggregateError([statement]), { errors: null });

	expect(mapDatabaseHttpError(unreadable).status).toBe(500);
});

test('a transaction whose outcome is unknown is never offered for a retry', () => {
	const lost = { code: 'ERR_POSTGRES_CONNECTION_CLOSED' };

	for (const cause of [lost, new AggregateError([lost, lost])]) {
		const result = mapDatabaseHttpError(
			new PersistenceError('DATABASE_TRANSACTION_UNKNOWN', { data: 'unknown', cause }),
		);

		expect(result.status).toBe(500);
	}
});

describe('uniqueFieldError', () => {
	const violation = (properties: Record<string, unknown>) =>
		Object.assign(new Error('duplicate'), {
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno: '23505',
			table: 'products',
			...properties,
		});

	const fields = ['slug', 'order', 'name', 'a'.repeat(60)];

	const named = (error: unknown, table: string | undefined = 'products') =>
		Object.keys(Object(uniqueFieldError(error, fields, table)?.details));

	test.each([
		[{ detail: 'Key (slug)=(a) already exists.' }, ['slug']],
		[{ detail: 'Key (workspace_id, slug)=(1, a) already exists.' }, ['slug']],
		[{ detail: 'Key ("order")=(1) already exists.' }, ['order']],
		// Row-level security leaves the detail out.
		[{ constraint: 'products_slug_key' }, ['slug']],
		[{ constraint: 'products_workspace_id_slug_key' }, ['slug']],
		[{ constraint: 'idx_products_slug_unique' }, ['slug']],
		[{ constraint: 'idx_products_workspace_id_name_unique' }, ['name']],
		[{ detail: 'Key (slug, name)=(a, b) already exists.' }, []],
		[{ detail: 'Key (sku)=(a) already exists.' }, []],
		[{ detail: 'Key (lower(slug))=(a) already exists.' }, []],
		[{ constraint: 'products_pkey' }, []],
		[{ constraint: 'products_slug_name_key' }, []],
		[{}, []],
		[{ errno: '23503', detail: 'Key (slug)=(a) already exists.' }, []],
	])('names the one input field the constraint covers: %o', (properties, expected) => {
		expect(named(violation(properties))).toEqual(expected);
		expect(named(new PersistenceError('DATABASE_OPERATION_FAILED'))).toEqual([]);
	});

	test.each([{ detail: 'Key (slug)=(a) already exists.' }, { constraint: 'audit_log_slug_key' }])(
		'leaves a violation in another table than the route writes a conflict: %o',
		(properties) => {
			const elsewhere = violation({ table: 'audit_log', ...properties });

			expect(named(elsewhere)).toEqual([]);
			expect(named(elsewhere, 'audit_log')).toEqual(['slug']);
			expect(mapDatabaseHttpError(elsewhere).status).toBe(409);
		},
	);

	test('goes by the table of the violation where the route has no model', () => {
		const own = violation({ constraint: 'products_slug_key' });

		expect(Object.keys(Object(uniqueFieldError(own, fields, undefined)?.details))).toEqual([
			'slug',
		]);
	});

	test('names no field for a conflict without the violation itself', () => {
		expect(named(new PersistenceError('DATABASE_UNIQUE_CONSTRAINT'))).toEqual([]);
	});

	test('reads through the wrappers of a rolled-back transaction, and no committed write', () => {
		const cause = new PersistenceError('DATABASE_UNIQUE_CONSTRAINT', {
			cause: violation({ constraint: 'products_slug_key' }),
		});

		expect(
			named(new PersistenceError('DATABASE_TRANSACTION_FAILED', { cause, data: 'rolled-back' })),
		).toEqual(['slug']);
		expect(
			named(new PersistenceError('DATABASE_POST_COMMIT_FAILED', { cause, data: 'committed' })),
		).toEqual([]);
		expect(named(new Error('plain'))).toEqual([]);
	});
});

test('a unique violation answers an uncached 409 that carries nothing from its cause', async () => {
	const marker = 'opaque-persistence-payload';

	const failure = new PersistenceError('DATABASE_UNIQUE_CONSTRAINT', {
		cause: { marker },
		data: 'rolled-back',
		result: { ok: true, value: { marker } },
	});

	expect('status' in failure).toBe(false);
	const response = errorResponse(failure);

	expect(response.status).toBe(409);
	expect(response.headers.get('cache-control')).toBe('no-store');
	expect(await response.json()).toEqual({
		error: 'A record with these values already exists.',
		code: 'conflict',
	});
});

test('a missing required column is named in the log and not to the client', async () => {
	const logged = spyOn(appLogger, 'error').mockImplementation(() => {});

	try {
		const failure = mapDatabaseError(
			Object.assign(new Error('null value in column'), {
				code: 'ERR_POSTGRES_SERVER_ERROR',
				errno: '23502',
				table: 'products',
				column: 'sku',
			}),
		);

		expect(failure.message).toBe('Required field is missing: products.sku.');

		for (const error of [
			failure,
			new PersistenceError('DATABASE_TRANSACTION_FAILED', {
				cause: failure,
				data: 'rolled-back',
			}),
		]) {
			const response = errorResponse(error);

			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({
				error: 'Required field is missing.',
				code: 'bad_request',
			});
			expect(logged).toHaveBeenLastCalledWith('Unhandled request error', { status: 400, error });
		}

		expect(logged).toHaveBeenCalledTimes(2);
	} finally {
		logged.mockRestore();
	}
});
