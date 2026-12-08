import { describe, expect, test } from 'bun:test';

import { createdResponse, noContentResponse } from '@getstrata/core/http/response';

describe('JSON response helpers', () => {
	test('createdResponse defaults to 201 and keeps caller headers', async () => {
		const response = createdResponse({ id: 7 }, { headers: { location: '/items/7' } });

		expect(response.status).toBe(201);
		expect(response.headers.get('location')).toBe('/items/7');
		expect(response.headers.get('content-type')).toContain('application/json');
		expect(await response.json()).toEqual({ id: 7 });
	});

	test('createdResponse honours an explicit status', () => {
		expect(createdResponse({ queued: true }, { status: 202 }).status).toBe(202);
	});

	test('noContentResponse is an empty 204', async () => {
		const response = noContentResponse();

		expect(response.status).toBe(204);
		expect(response.body).toBeNull();
		expect(await response.text()).toBe('');
	});
});
