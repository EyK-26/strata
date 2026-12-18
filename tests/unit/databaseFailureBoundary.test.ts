import { expect, spyOn, test } from 'bun:test';

import {
	isPostgresError,
	isUniqueConstraintError,
	mapDatabaseError,
	withDatabaseErrorHandling,
} from '@getstrata/core/database/errors';
import { mapDatabaseHttpError } from '@getstrata/core/http/databaseError';
import { errorResponse } from '@getstrata/core/http/response';
import { webErrorResponse } from '@getstrata/core/http/webErrorResponse';
import { Logger, runWithLogger } from '@getstrata/core/logging/logger';

const native = (errno: string) =>
	Object.assign(new Error('private SQL and credentials'), {
		code: 'ERR_POSTGRES_SERVER_ERROR',
		errno,
		detail: 'private row',
		constraint: 'private index',
	});

test('domain, filesystem and unmarked SQLSTATE fields are never native database failures', async () => {
	for (const error of [
		{ code: '23505' },
		{ errno: '23505' },
		{ code: 'DOMAIN_REJECTED', errno: '40001' },
		Object.assign(new Error('missing file'), { code: 'ENOENT', errno: -2 }),
		Object.create({ code: 'ERR_POSTGRES_SERVER_ERROR', errno: '23505' }),
	]) {
		expect(isPostgresError(error)).toBe(false);
		expect(isUniqueConstraintError(error)).toBe(false);
		await expect(
			withDatabaseErrorHandling(async () => {
				throw error;
			}),
		).rejects.toBe(error);
	}

	let reads = 0;

	const error = Object.defineProperty({}, 'code', {
		get() {
			reads++;

			return 'ERR_POSTGRES_SERVER_ERROR';
		},
	});

	expect(isPostgresError(error)).toBe(false);
	expect(reads).toBe(0);
});

test('database HTTP causes stay opaque without losing the original failure chain', () => {
	const error = native('XX000');

	const neutral = mapDatabaseError(error);

	const mapped = mapDatabaseHttpError(neutral);

	expect(mapped.cause).toBe(neutral);
	expect(neutral.cause).toBe(error);
	expect(Object.getOwnPropertyDescriptor(mapped, 'cause')?.enumerable).toBe(false);
	expect(JSON.stringify(mapped)).not.toContain('private');
});

test('a non-Error rejection stays out of the production error page', async () => {
	const logs = spyOn(console, 'error').mockImplementation(() => {});

	try {
		for (const errorDetails of [false, true]) {
			logs.mockClear();
			const response = await runWithLogger(new Logger('boundary', { errorDetails }), () =>
				webErrorResponse(
					'private failure',
					new Request('https://example.test/', { headers: { accept: 'text/html' } }),
					{ enabled: true, production: true },
				),
			);

			expect(response?.status).toBe(500);
			expect(await response?.text()).not.toContain('private failure');
			expect(logs).toHaveBeenCalledTimes(1);
			expect(JSON.parse(String(logs.mock.calls[0]?.[0]))).toMatchObject({
				level: 'error',
				channel: 'boundary',
				message: 'Unhandled request error',
				status: 500,
				error: errorDetails ? 'private failure' : '[redacted]',
				timestamp: expect.any(String),
			});

			if (errorDetails) {
				expect(JSON.stringify(logs.mock.calls)).toContain('private failure');
			} else {
				expect(JSON.stringify(logs.mock.calls)).not.toContain('private failure');
			}
		}
	} finally {
		logs.mockRestore();
	}
});

test('native PostgreSQL HTTP responses and logs use only safe messages', async () => {
	const error = native('XX000');

	const logs = spyOn(console, 'error').mockImplementation(() => {});

	try {
		const response = errorResponse(error);

		expect(await response.text()).not.toContain('private');
		const html = await webErrorResponse(
			error,
			new Request('https://example.test/', { headers: { accept: 'text/html' } }),
			{ enabled: true, production: false },
		);

		expect(await html?.text()).not.toContain('private');
		expect(logs).toHaveBeenCalled();
		expect(JSON.stringify(logs.mock.calls)).not.toContain('private');
	} finally {
		logs.mockRestore();
	}
});

test('a database 500 logs the original failure with its code and SQLSTATE', async () => {
	const logs = spyOn(console, 'error').mockImplementation(() => {});

	const failure = Object.assign(new Error('private SQL and credentials'), {
		code: 'ERR_POSTGRES_SERVER_ERROR',
		errno: 'XX000',
		detail: 'private row',
		constraint: 'tasks_owner_fk',
		table: 'tasks',
	});

	try {
		for (const errorDetails of [false, true]) {
			for (const error of [failure, mapDatabaseError(failure)]) {
				logs.mockClear();
				const response = await runWithLogger(new Logger('boundary', { errorDetails }), () =>
					webErrorResponse(
						error,
						new Request('https://example.test/', { headers: { accept: 'text/html' } }),
						{ enabled: true, production: true },
					),
				);

				expect(response?.status).toBe(500);
				expect(await response?.text()).not.toContain('private');
				expect(logs).toHaveBeenCalledTimes(1);
				const entry = JSON.parse(String(logs.mock.calls[0]?.[0]));

				const native = error === failure ? entry.error : entry.error.cause;

				if (error !== failure) {
					expect(entry.error).toMatchObject({
						name: 'PersistenceError',
						code: 'DATABASE_OPERATION_FAILED',
					});
				}

				expect(native).toMatchObject({ code: 'ERR_POSTGRES_SERVER_ERROR', sqlState: 'XX000' });
				// Row values never reach the log; messages, stacks and schema names only with details.
				expect(JSON.stringify(entry)).not.toContain('private row');

				if (errorDetails) {
					expect(native).toMatchObject({
						message: 'private SQL and credentials',
						constraint: 'tasks_owner_fk',
						table: 'tasks',
						stack: expect.stringContaining('private SQL'),
					});
				} else {
					expect(native.message).toBe('[redacted]');
					expect(JSON.stringify(entry)).not.toContain('private');
					expect(JSON.stringify(entry)).not.toContain('tasks_owner_fk');
				}
			}
		}
	} finally {
		logs.mockRestore();
	}
});

test('only a PostgreSQL driver error with a well-formed SQLSTATE logs one', () => {
	const logs = spyOn(console, 'error').mockImplementation(() => {});

	try {
		const logger = new Logger('boundary');

		for (const error of [
			Object.assign(new Error('file'), { code: 'ENOENT', errno: 'ABCDE' }),
			Object.assign(new Error('driver'), { code: 'ERR_POSTGRES_SERVER_ERROR', errno: 23505 }),
			Object.assign(new Error('driver'), { code: 'ERR_POSTGRES_SERVER_ERROR', errno: '2350' }),
		]) {
			logs.mockClear();
			logger.error('failure', { error });
			expect(JSON.parse(String(logs.mock.calls[0]?.[0])).error.sqlState).toBeUndefined();
		}
	} finally {
		logs.mockRestore();
	}
});
