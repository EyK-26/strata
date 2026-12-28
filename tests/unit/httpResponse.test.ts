import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { ConflictError, ForbiddenError, HttpError } from '#core/errors/http';
import {
	createJsonErrorMiddleware,
	errorResponse,
	refusalResponse,
	withErrorHandling,
} from '#core/http/response';
import { Logger, runWithLogger } from '#core/logging/logger';

const previousFrontendMode = process.env.FRONTEND_MODE;

afterEach(() => {
	if (previousFrontendMode === undefined) {
		delete process.env.FRONTEND_MODE;
	} else {
		process.env.FRONTEND_MODE = previousFrontendMode;
	}
});

test('a refusal a handler answers with is not logged as a failure', async () => {
	const lines: string[] = [];

	const record = (message: string) => lines.push(message);

	const response = await runWithLogger(
		{ debug: record, info: record, warn: record, error: record },
		async () => refusalResponse(503, 'Try again later.'),
	);

	expect([response.status, await response.json()]).toEqual([
		503,
		{ error: 'Try again later.', code: 'service_unavailable' },
	]);
	expect(lines).toEqual([]);
});

test('every status the framework names has a code of its own', () => {
	for (const [status, code] of [
		[408, 'request_timeout'],
		[502, 'bad_gateway'],
		[418, 'request_failed'],
		[599, 'internal_error'],
	] as const) {
		expect(new HttpError(status, 'refused').code).toBe(code);
	}
});

describe('withErrorHandling', () => {
	test('unknown exceptions become a generic 500 and are logged with their stack', async () => {
		process.env.FRONTEND_MODE = 'api';
		const errorLog = spyOn(console, 'error').mockImplementation(() => undefined);

		try {
			const handler = withErrorHandling(async (_request: Request) => {
				throw new TypeError("undefined is not an object (evaluating 'table.columns.map')");
			});

			const response = await runWithLogger(new Logger('development', { errorDetails: true }), () =>
				handler(new Request('http://app.test/api/things')),
			);

			expect(response.status).toBe(500);
			expect(response.headers.get('cache-control')).toBe('no-store');
			expect(await response.json()).toEqual({
				code: 'internal_error',
				error: 'Internal server error.',
			});

			const logged = errorLog.mock.calls.map((call) => String(call[0])).join('\n');

			expect(logged).toContain('Unhandled request error');
			expect(logged).toContain('table.columns.map');
		} finally {
			errorLog.mockRestore();
		}
	});

	test('HttpError instances keep their status and message and are not logged as server errors', async () => {
		process.env.FRONTEND_MODE = 'api';
		const errorLog = spyOn(console, 'error').mockImplementation(() => undefined);

		try {
			const handler = withErrorHandling(async (_request: Request) => {
				throw new ConflictError('Email is already registered.');
			});

			const response = await handler(new Request('http://app.test/api/things'));

			expect(response.status).toBe(409);
			expect(response.headers.get('cache-control')).toBe('no-store');
			expect(await response.json()).toEqual({
				code: 'conflict',
				error: 'Email is already registered.',
			});
			expect(errorLog).not.toHaveBeenCalled();
		} finally {
			errorLog.mockRestore();
		}
	});

	test('an error takes its code second and its details third', async () => {
		const error = new ConflictError('Already archived.', 'already_archived', { id: 9 });

		expect(await errorResponse(error).json()).toEqual({
			code: 'already_archived',
			error: 'Already archived.',
			details: { id: 9 },
		});

		// @ts-expect-error details are not accepted where the code goes
		new ConflictError('Already archived.', { id: 9 });
	});

	test('driver constraint errors map to 4xx without echoing SQL details', async () => {
		process.env.FRONTEND_MODE = 'api';
		const handler = withErrorHandling(async (_request: Request) => {
			throw Object.assign(
				new Error('duplicate key value violates unique constraint "users_email_key"'),
				{
					code: 'ERR_POSTGRES_SERVER_ERROR',
					errno: '23505',
					detail: 'Key (email)=(owner@example.test) already exists.',
					constraint: 'users_email_key',
				},
			);
		});

		const response = await handler(new Request('http://app.test/api/things'));

		expect(response.status).toBe(409);
		const body = (await response.json()) as { error: string };

		expect(body.error).toBe('A record with these values already exists.');
		expect(body.error).not.toContain('users_email_key');
		expect(body.error).not.toContain('owner@example.test');
	});
});

describe('createJsonErrorMiddleware', () => {
	test('maps thrown ForbiddenError to JSON 403', async () => {
		const middleware = createJsonErrorMiddleware();

		const response = await middleware(
			new Request('http://app.test/api/v1/auth/login'),
			async () => {
				throw new ForbiddenError('Invalid or missing CSRF token.');
			},
		);

		expect(response.status).toBe(403);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(await response.json()).toEqual({
			code: 'forbidden',
			error: 'Invalid or missing CSRF token.',
		});
	});
});

test('API error context overrides HTML negotiation in nested wrappers', async () => {
	process.env.FRONTEND_MODE = 'react';
	const handler = withErrorHandling(
		async (_request: Request) => {
			throw new ForbiddenError('Signature rejected.');
		},
		{ enabled: true },
	);

	const response = await createJsonErrorMiddleware()(
		new Request('http://app.test/billing/webhooks/stripe', { headers: { accept: 'text/html' } }),
		() => handler(new Request('http://app.test/billing/webhooks/stripe')),
	);

	expect(response.status).toBe(403);
	expect(response.headers.get('content-type')).toContain('application/json');
	expect(await response.json()).toEqual({ code: 'forbidden', error: 'Signature rejected.' });
});

test('private JSON preserves payload, status and multiple cookies without changing public defaults', async () => {
	const { jsonResponse, privateJsonResponse } = await import('#core/http/response');

	const headers = new Headers({ 'Cache-Control': 'public, max-age=60', 'X-Custom': 'retained' });

	headers.append('Set-Cookie', 'one=1; HttpOnly');
	headers.append('Set-Cookie', 'two=2; HttpOnly');
	const response = privateJsonResponse({ identity: 7 }, { status: 201, headers });

	expect(response.status).toBe(201);
	expect(await response.json()).toEqual({ identity: 7 });
	expect(response.headers.get('cache-control')).toBe('private, no-store');
	expect(response.headers.get('x-custom')).toBe('retained');
	expect(response.headers.getSetCookie()).toEqual(headers.getSetCookie());
	expect(headers.get('cache-control')).toBe('public, max-age=60');
	expect(jsonResponse({ public: true }).headers.get('cache-control')).toBeNull();
});

test('API context keeps throttle errors JSON inside HTML owners on custom prefixes and HTMX', async () => {
	const { createWebErrorMiddleware } = await import('#core/http/response');

	const { tooManyRequestsResponse } = await import('#core/http/throttleResponse');

	const variants: Record<string, string>[] = [
		{ accept: 'text/html' },
		{ accept: 'text/html', 'hx-request': 'true' },
	];

	for (const headers of variants) {
		const request = new Request('https://app.test/service/limits', { headers });

		const response = await createWebErrorMiddleware({ enabled: true })(request, () =>
			createJsonErrorMiddleware()(request, () =>
				tooManyRequestsResponse(request, 'Too many requests.', 23),
			),
		);

		expect(response.status).toBe(429);
		expect(response.headers.get('content-type')).toContain('application/json');
		expect(response.headers.get('retry-after')).toBe('23');
		expect(await response.json()).toEqual({
			code: 'too_many_requests',
			error: 'Too many requests.',
		});
	}
});
