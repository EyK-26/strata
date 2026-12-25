import { describe, expect, test } from 'bun:test';

import { HttpError, NotFoundError, toHttpError } from '@getstrata/core/errors/http';
import { errorResponse } from '@getstrata/core/http/response';
import { webErrorResponse } from '@getstrata/core/http/webErrorResponse';

/** Shape shared by many SDK and fetch-client errors. */
class UpstreamApiError extends Error {
	readonly status: number;
	readonly details = { apiKey: 'sk-upstream-secret', requestId: 'req_123' };

	constructor(status: number) {
		super('Upstream rejected key sk-upstream-secret');
		this.status = status;
	}
}

describe('foreign errors never expose their message or details', () => {
	test('a JSON response keeps the status but uses a generic message without details', async () => {
		const response = errorResponse(new UpstreamApiError(401));

		expect(response.status).toBe(401);
		expect(await response.json()).toEqual({ code: 'unauthorized', error: 'Unauthorized' });
	});

	test('an HTML response does not render the foreign message', async () => {
		const response = await webErrorResponse(
			new UpstreamApiError(409),
			new Request('http://example.test/projects', { headers: { accept: 'text/html' } }),
			{ enabled: true, production: false },
		);

		expect(response?.status).toBe(409);
		expect(await response?.text()).not.toContain('sk-upstream-secret');
	});

	test('unlisted statuses fall back to a generic message for their class', () => {
		expect(toHttpError({ status: 429, message: 'quota for key sk-x' })?.message).toBe(
			'Request failed',
		);
		expect(toHttpError({ status: 502, message: 'upstream host 10.0.0.7' })?.message).toBe(
			'Internal server error.',
		);
	});

	test('framework HTTP errors keep their status, message and details', async () => {
		const response = errorResponse(new NotFoundError('Project not found', { id: 9 }));

		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({
			code: 'not_found',
			error: 'Project not found',
			details: { id: 9 },
		});

		const teapot = new HttpError(418, 'teapot', { brewing: true });

		expect(toHttpError(teapot)).toBe(teapot);
	});
});
