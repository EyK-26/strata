import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from 'bun:test';

import { HttpError, NotFoundError, toHttpError } from '#core/errors/http';
import { errorResponse, withErrorHandling } from '#core/http/response';
import { appLogger } from '#core/logging/logger';

/** Shape shared by many SDK and fetch-client errors. */
class UpstreamApiError extends Error {
	readonly details = { apiKey: 'sk-upstream-secret', requestId: 'req_123' };

	constructor(readonly status: number) {
		super('Upstream rejected key sk-upstream-secret');
	}
}

const unreadable = Object.defineProperty(new Error('unreadable'), 'status', {
	get() {
		throw new Error('status cannot be read');
	},
});

const unreadableCode = Object.defineProperty(new Error('unreadable'), 'code', {
	get() {
		throw new Error('code cannot be read');
	},
});

const thrown: [string, unknown][] = [
	['401', new UpstreamApiError(401)],
	['404', new UpstreamApiError(404)],
	['429', new UpstreamApiError(429)],
	['500', new UpstreamApiError(500)],
	['a status that throws', unreadable],
	['a code that throws', unreadableCode],
	['a plain object', { status: 403, message: 'sk-upstream-secret' }],
	['null', null],
	['a string', 'sk-upstream-secret'],
];

let logged: Mock<typeof appLogger.error>;

beforeEach(() => {
	logged = spyOn(appLogger, 'error').mockImplementation(() => {});
});

afterEach(() => logged.mockRestore());

const answer = (error: unknown, accept: string) =>
	withErrorHandling(
		(_request: Request) => {
			throw error;
		},
		{ enabled: true, production: true },
	)(new Request('http://example.test/projects', { headers: { accept } }));

describe('what an application did not throw as a refusal is a server error', () => {
	test.each(thrown)('%s answers a JSON client 500 and is logged once', async (_name, error) => {
		const response = await answer(error, 'application/json');

		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({
			code: 'internal_error',
			error: 'Internal server error.',
		});
		expect(logged).toHaveBeenCalledTimes(1);
	});

	test.each(thrown)('%s answers a page 500 without a redirect', async (_name, error) => {
		const response = await answer(error, 'text/html');

		expect(response.status).toBe(500);
		expect(response.headers.has('location')).toBe(false);
		expect(await response.text()).not.toContain('sk-upstream-secret');
		expect(logged).toHaveBeenCalledTimes(1);
	});

	test('framework HTTP errors keep their status, message and details', async () => {
		const response = errorResponse(new NotFoundError('Project not found', undefined, { id: 9 }));

		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({
			code: 'not_found',
			error: 'Project not found',
			details: { id: 9 },
		});
		expect((await answer(new HttpError(429, 'Slow down.'), 'text/html')).status).toBe(429);

		const teapot = new HttpError(418, 'teapot', undefined, { brewing: true });

		expect(toHttpError(teapot)).toBe(teapot);
		expect(logged).not.toHaveBeenCalled();
	});
});
