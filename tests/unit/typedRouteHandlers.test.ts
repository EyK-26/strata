import { expect, test } from 'bun:test';

import { composeMiddleware, type Middleware } from '#core/http/middleware';
import type { RouteRequest } from '#core/http/route';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import { withJsonErrorHandling } from '../helpers/jsonErrors';
import { bunRoutes } from '../helpers/openServer';

import { createMockDependencies } from './testHelpers';

test('typed composition retains native Bun params, request identity, order and short circuits', async () => {
	const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

	const calls: string[] = [];

	let native: Request | undefined;

	const outer: Middleware = async (request, next) => {
		native = request;
		calls.push('outer-before');
		const response = await next();

		calls.push('outer-after');

		return response;
	};

	const inner: Middleware = async (_request, next) => {
		calls.push('inner-before');
		const response = await next();

		calls.push('inner-after');

		return response;
	};

	const handler = async (request: RouteRequest<{ id: string }>) => {
		expect(request === native).toBe(true);
		expect(request).toBeInstanceOf(Request);
		calls.push('handler');

		return Response.json({ id: request.params.id });
	};

	const route = kernel.route(withJsonErrorHandling(composeMiddleware(outer, inner)(handler)));

	const denied = composeMiddleware(async () => new Response('denied', { status: 403 }))(handler);

	const server = Bun.serve({
		port: 0,
		routes: bunRoutes({ '/items/:id': route, '/denied/:id': denied }),
	});

	try {
		const response = await fetch(`http://localhost:${server.port}/items/42`);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ id: '42' });
		expect(calls).toEqual([
			'outer-before',
			'inner-before',
			'handler',
			'inner-after',
			'outer-after',
		]);
		calls.length = 0;
		expect((await fetch(`http://localhost:${server.port}/denied/42`)).status).toBe(403);
		expect(calls).toEqual([]);
	} finally {
		server.stop(true);
	}
});
