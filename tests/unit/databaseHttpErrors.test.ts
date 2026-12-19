import { describe, expect, test } from 'bun:test';

import { PersistenceError, QueryInputError } from '@getstrata/core/database/errors';
import {
	BadRequestError,
	ConflictError,
	ForbiddenError,
	HttpError,
	UnprocessableEntityError,
} from '@getstrata/core/errors/http';
import { mapDatabaseHttpError } from '@getstrata/core/http/databaseError';

describe('mapDatabaseHttpError', () => {
	test('returns existing http errors unchanged', () => {
		const original = new BadRequestError('already mapped');

		expect(mapDatabaseHttpError(original)).toBe(original);
	});

	test('keeps ForbiddenError as 403 even when instanceof HttpError fails', () => {
		const fromPublicEntry = new ForbiddenError();

		const mappedFromPublic = mapDatabaseHttpError(fromPublicEntry);

		expect(mappedFromPublic).toBe(fromPublicEntry);
		expect(mappedFromPublic.status).toBe(403);

		class ForeignForbidden extends Error {
			readonly status = 403;

			constructor() {
				super('Forbidden');
				this.name = 'ForbiddenError';
			}
		}

		const foreign = new ForeignForbidden();

		const mappedForeign = mapDatabaseHttpError(foreign);

		expect(foreign instanceof HttpError).toBe(false);
		expect(mappedForeign.status).toBe(403);
		expect(mappedForeign.message).toBe('Forbidden');
	});

	test('maps unknown errors to a generic 500 without leaking the message', () => {
		expect(mapDatabaseHttpError(new Error('boom')).status).toBe(500);
		expect(mapDatabaseHttpError(new Error('boom')).message).toBe('Internal server error.');
		expect(mapDatabaseHttpError('plain failure').status).toBe(500);
		expect(mapDatabaseHttpError(null).message).toBe('Internal server error.');
		expect(mapDatabaseHttpError(123).message).toBe('Internal server error.');
	});

	test('maps driver codes that are not a SQLSTATE to a generic 500', () => {
		// The removed SQLite driver's constraint codes are no longer classified as 4xx.
		const removed = mapDatabaseHttpError({
			code: 'SQLITE_CONSTRAINT_UNIQUE',
			errno: 2067,
			message: 'UNIQUE constraint failed: users.email',
		});

		expect(removed.status).toBe(500);
		expect(removed.message).toBe('Internal server error.');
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
	expect(mapped.details).toEqual({
		code: 'DATABASE_POST_COMMIT_FAILED',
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
