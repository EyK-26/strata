import { expect, test } from 'bun:test';

import { createLocalInspector } from '@getstrata/bootstrap/metricsRoutes';
import { createInProcessHandler } from '@getstrata/bootstrap/web/server';
import { CORE_HTTP_METRICS_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { PrometheusRegistry } from '@getstrata/core/metrics/prometheus';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { inspectionMiddleware } from '../../src/bootstrap/localInspector';
import { ServiceContainer } from '../../src/core/contracts/container';
import { recordDatabaseQuery } from '../../src/core/database/queryDiagnostics';

import { createMockDependencies } from './testHelpers';

test('local inspection shares final transport status with Prometheus and retains only templates and measurements', async () => {
	const inspector = createLocalInspector({ queries: true });

	const metrics = new PrometheusRegistry();

	const container = new ServiceContainer();

	container.set(CORE_HTTP_METRICS_TOKEN, metrics);
	const kernel = createHttpKernel(
		createMockDependencies(container, undefined, undefined, undefined, {
			extensions: { inspector },
		}),
	);

	const routes = kernel.routes({
		'/items/:id': {
			GET: kernel.route(() => {
				const finish = recordDatabaseQuery("select 'confidential'");

				finish?.();

				return new Response('confidential', { status: 202 });
			}),
		},
	});

	const handle = createInProcessHandler({ routes, environment: { FRONTEND_MODE: 'api' } });

	const response = await handle(
		new Request('https://private.test/items/confidential?token=confidential', {
			headers: { cookie: 'secret=confidential' },
		}),
	);

	expect(response.status).toBe(202);
	expect(inspector.snapshot()).toMatchObject([
		{ method: 'GET', status: 202, route: '/items/:id', queries: { count: 1 } },
	]);
	expect(metrics.renderMetrics()).toContain(
		'http_requests_total{method="GET",path="/items/:id",status="202"} 1',
	);
	expect(inspector.dashboard()).toContain('GET  /items/:id');
	expect(JSON.stringify(inspector.snapshot())).not.toContain('confidential');
	expect(inspector.dashboard()).not.toContain('private.test');
	expect(inspector.snapshot()[0]?.durationMs).toBeGreaterThanOrEqual(0);
});

test('app-owned rings stay bounded across wrapping and clear without mutating earlier snapshots', async () => {
	for (const capacity of [0, 1.2, 1001]) {
		expect(() => createLocalInspector({ capacity })).toThrow('capacity');
	}

	const inspector = createLocalInspector({ capacity: 2 });

	const middleware = inspectionMiddleware(inspector);

	const request = new Request('https://example.test/secret', { method: 'PRIVATE' });

	await middleware(request, async () => new Response());
	const first = inspector.snapshot();

	await middleware(request, async () => new Response(null, { status: 204 }));
	await expect(
		middleware(request, async () => {
			throw new Error('confidential');
		}),
	).rejects.toThrow('confidential');
	expect(inspector.snapshot().map((item) => item.status)).toEqual([204, 500]);
	expect(first).toHaveLength(1);
	expect(first[0]).toMatchObject({ method: 'OTHER', route: '__unmatched__', status: 200 });
	expect(first[0]?.queries).toBeUndefined();
	expect(Object.isFrozen(first[0])).toBeTrue();
	expect(inspector.dashboard()).not.toContain('confidential');
	expect(createLocalInspector().snapshot()).toHaveLength(0);
	inspector.clear();
	expect(inspector.snapshot()).toHaveLength(0);
});

test('concurrent requests use separate query measurements and the transport can finish a timed-out handler', async () => {
	const inspector = createLocalInspector({ queries: true });

	const middleware = inspectionMiddleware(inspector);

	const request = new Request('https://example.test/secret');

	await Promise.all(
		[1, 2].map((n) =>
			middleware(request, async () => {
				for (let i = 0; i < n; i++) {
					const finish = recordDatabaseQuery('secret');

					await Promise.resolve();
					finish?.();
				}

				return new Response(null, { status: 200 + n });
			}),
		),
	);
	for (const row of inspector.snapshot()) {
		expect(row.queries?.count).toBe(row.status - 200);
	}

	const transport: { observe?: (status: number, elapsed: number) => void } = {};

	await runWithRequestMeta(
		{ ipAddress: null, userAgent: null, transport, routeTemplate: '/timed' },
		() =>
			middleware(request, async () => {
				const finish = recordDatabaseQuery('secret');

				transport.observe?.(504, 50);
				finish?.();

				return new Response();
			}),
	);
	expect(inspector.snapshot().at(-1)).toEqual({
		method: 'GET',
		route: '/timed',
		queries: { count: 1, durationMs: 0 },
		status: 504,
		durationMs: 50,
	});
});
