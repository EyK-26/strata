import { describe, expect, test } from 'bun:test';

import { composeMiddleware } from '#core/http/middleware';

describe('composeMiddleware', () => {
	test('runs middleware in order and passes control to the handler', async () => {
		const order: string[] = [];

		const handler = composeMiddleware(
			async (_req, next) => {
				order.push('first');
				const response = await next();

				order.push('first-after');

				return response;
			},
			async (_req, next) => {
				order.push('second');

				return await next();
			},
		)(async () => {
			order.push('handler');

			return Response.json({ ok: true });
		});

		const response = await handler(new Request('http://example.test'));

		expect(response.status).toBe(200);
		expect(order).toEqual(['first', 'second', 'handler', 'first-after']);
	});
});
