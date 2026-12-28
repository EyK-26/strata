import { expect, spyOn, test } from 'bun:test';

import { HttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import { enterTransport } from '../helpers/enterTransport';

import { createMockDependencies } from './testHelpers';

test('public document policies do not require auth, membership or workspace services', async () => {
	const output = spyOn(console, 'log').mockImplementation(() => {});

	const kernel = new HttpKernel(createMockDependencies(new ServiceContainer()));

	try {
		const handler = enterTransport(
			kernel.document(
				async () => new Response('shell', { headers: { 'content-type': 'text/html' } }),
			),
		);

		const response = await handler(new Request('http://local.test/console/orders'));

		expect(response.status).toBe(200);
		expect(response.headers.get('content-security-policy')).toBeTruthy();
		expect(response.headers.get('x-frame-options')).toBe('DENY');
		expect(response.headers.get('x-request-id')).toBeTruthy();
		const logs = output.mock.calls
			.map((call) => JSON.parse(String(call[0])))
			.filter((row) => row.message === 'HTTP request completed');

		expect(logs).toHaveLength(1);
		expect(logs[0]?.requestId).toBe(response.headers.get('x-request-id'));
	} finally {
		output.mockRestore();
	}
});
