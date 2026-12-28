import { describe, expect, test } from 'bun:test';

import { createMetricsMiddleware } from '#core/http/metricsMiddleware';
import { composeMiddleware } from '#core/http/middleware';
import type { Middleware } from '#core/http/middleware';
import { currentRequestMeta } from '#core/http/requestMetaContext';
import { PrometheusRegistry } from '#core/metrics/prometheus';

import { enterTransport } from '../helpers/enterTransport';
import { serve } from '../helpers/openServer';
import { requestCounts } from '../helpers/requestMetrics';

const prometheusRegistry = new PrometheusRegistry();

describe('prometheusRegistry', () => {
	test('renders counter metrics', () => {
		prometheusRegistry.clear();
		prometheusRegistry.recordHttpRequest(
			{ method: 'GET', path: '/api/v1/projects', status: '200' },
			1,
		);

		const output = prometheusRegistry.renderMetrics();

		expect(output).toContain('http_requests_total');
		expect(output).toContain('method="GET"');
	});

	test('aggregates durations into a bounded histogram', () => {
		prometheusRegistry.clear();
		const labels = { method: 'POST', path: '/api/v1/orders', status: '500' };

		prometheusRegistry.recordHttpRequest(labels, 3);
		prometheusRegistry.recordHttpRequest(labels, 30);
		prometheusRegistry.recordHttpRequest(labels, 20_000);

		for (let index = 0; index < 100_000; index += 1) {
			prometheusRegistry.recordHttpRequest({ method: 'GET', path: '/health', status: '200' }, 1);
		}

		const output = prometheusRegistry.renderMetrics();

		const buckets = output
			.split('\n')
			.filter((line) => line.startsWith('http_request_duration_ms_bucket{'));

		// Eleven bounds and +Inf, for each of the two series.
		expect(buckets).toHaveLength(24);
		expect(output).toContain('le="5"');
		expect(output).toContain('le="+Inf"');
		expect(output).toContain('http_request_duration_ms_count{');
		expect(output).toMatch(
			/http_request_duration_ms_count\{method="GET",path="\/health",status="200"\} 100000/,
		);
		expect(output).not.toContain('100003');
		prometheusRegistry.clear();
	});
});

describe('bounded route metrics', () => {
	test('caps retained series and scrape output under 100,000 unique labels', () => {
		const registry = new PrometheusRegistry();

		for (let index = 0; index < 100_000; index += 1) {
			const labels = { method: `METHOD${index}`, path: `/unknown/${index}`, status: '999' };

			registry.recordHttpRequest(labels, 12);
		}

		// The series a registry keeps and the one the rest share.
		expect(requestCounts(registry)).toMatchObject({ series: 4097, total: 100_000 });
		const output = registry.renderMetrics();

		expect(output).toContain('path="__overflow__"');
		expect(registry.renderMetrics()).toBe(output);
		registry.clear();
		expect(requestCounts(registry).series).toBe(0);
	});

	test('escapes labels, bounds them and times only valid durations', () => {
		const registry = new PrometheusRegistry();

		const labels = { method: 'GET', path: '/a"b\\c\nd', status: '200' };

		for (const duration of [NaN, Infinity, -1, 0]) {
			registry.recordHttpRequest(labels, duration);
		}

		const output = registry.renderMetrics();

		expect(output).toContain('path="/a\\"b\\\\c\\nd"');
		expect(output).toContain('status="200"} 4');
		expect(output).toContain('http_request_duration_ms_count{method="GET",path="/a');
		expect(output).toMatch(/http_request_duration_ms_count\{.*\} 1$/m);
		registry.recordHttpRequest({ ...labels, path: 'x'.repeat(1000) }, 1);
		expect(registry.renderMetrics()).not.toContain('x'.repeat(1000));
	});

	test('unknown URLs share one series and thrown errors are observed', async () => {
		prometheusRegistry.clear();
		const unmatched: Middleware = (_request, next) => {
			// A request that reaches no route has no registered template.
			currentRequestMeta().routeTemplate = undefined;

			return next();
		};

		const measured = composeMiddleware(unmatched, createMetricsMiddleware(prometheusRegistry));

		const handler = enterTransport(measured(() => new Response(null, { status: 404 })));

		for (let index = 0; index < 10_000; index += 1) {
			await handler(new Request(`http://example.test/arbitrary-slug-${index}?token=secret`));
		}

		const failure = enterTransport(
			measured(() => {
				throw new Error('failure');
			}),
		);

		await expect(failure(new Request('http://example.test/fail'))).rejects.toThrow('failure');
		expect(requestCounts(prometheusRegistry).series).toBe(2);
		expect(prometheusRegistry.renderMetrics()).toContain(
			'path="__unmatched__",status="404"} 10000',
		);
		expect(prometheusRegistry.renderMetrics()).not.toContain('secret');
		expect(requestCounts(prometheusRegistry).byStatus['500']).toBe(1);
		prometheusRegistry.clear();
	});

	test('real Bun JSON/HTML route maps preserve templates across concurrent requests', async () => {
		prometheusRegistry.clear();
		const measured = composeMiddleware(createMetricsMiddleware(prometheusRegistry));

		const routes = {
			'/api/orders/:slug': {
				GET: measured(async () => {
					await Bun.sleep(1);

					return Response.json({ route: currentRequestMeta().routeTemplate });
				}),
			},
			'/products/:slug': measured(async () => {
				await Bun.sleep(1);

				return new Response(currentRequestMeta().routeTemplate);
			}),
		};

		const unmatched = composeMiddleware(createMetricsMiddleware(prometheusRegistry))(
			() => new Response(null, { status: 404 }),
		);

		const server = serve({
			port: 0,
			hostname: '127.0.0.1',
			routes: { ...routes, '/*': unmatched },
		});

		try {
			const responses = await Promise.all(
				Array.from({ length: 100 }, async (_, index) => {
					const prefix = index % 2 ? '/products' : '/api/orders';

					const response = await fetch(
						new URL(`${prefix}/slug-${index}?private=hidden`, server.url),
					);

					return { prefix, body: await response.text() };
				}),
			);

			for (const { prefix, body } of responses) {
				expect(body).toContain(`${prefix}/:slug`);
			}

			for (let index = 0; index < 10; index += 1) {
				await fetch(new URL(`/random-path-${index}`, server.url));
			}

			expect(requestCounts(prometheusRegistry).series).toBe(3);
			expect(requestCounts(prometheusRegistry).total).toBe(110);
			expect(prometheusRegistry.renderMetrics()).not.toContain('slug-99');
			expect(prometheusRegistry.renderMetrics()).not.toContain('hidden');
		} finally {
			await server.stop(true);
			prometheusRegistry.clear();
		}
	});
});
