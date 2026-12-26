import { describe, expect, test } from 'bun:test';

import { PrometheusRegistry } from '#core/metrics/prometheus';

const prometheusRegistry = new PrometheusRegistry();

describe('prometheusRegistry.getHttpRequestSummary', () => {
	test('summarizes request counts by status and path', () => {
		prometheusRegistry.resetForTests();
		prometheusRegistry.incrementHttpRequest({
			method: 'GET',
			path: '/api/v1/projects',
			status: '200',
		});
		prometheusRegistry.incrementHttpRequest({
			method: 'GET',
			path: '/api/v1/projects',
			status: '200',
		});
		prometheusRegistry.incrementHttpRequest({
			method: 'POST',
			path: '/api/v1/projects',
			status: '422',
		});

		const summary = prometheusRegistry.getHttpRequestSummary();

		expect(summary.totalRequests).toBe(3);
		expect(summary.byStatus).toEqual({ '200': 2, '422': 1 });
		expect(summary.topPaths[0]).toEqual({
			method: 'GET',
			path: '/api/v1/projects',
			count: 2,
		});
	});
});
