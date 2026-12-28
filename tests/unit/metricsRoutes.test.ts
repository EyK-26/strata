import { describe, expect, test } from 'bun:test';

import { createMetricsRoutes } from '#bootstrap/metricsRoutes';
import { PrometheusRegistry } from '#core/metrics/prometheus';
import type { FailedJobObservation } from '#core/queue/failedJobMetrics';

import { restoreEnvVar } from '../helpers/restoreEnv';

function metricsRequest(headers?: Record<string, string>): Request {
	return new Request('http://localhost/metrics', { headers });
}

const prometheusRegistry = new PrometheusRegistry();

describe('createMetricsRoutes', () => {
	test('returns prometheus metrics with the expected content type', async () => {
		prometheusRegistry.clear();
		prometheusRegistry.recordHttpRequest(
			{
				method: 'GET',
				path: '/health',
				status: '200',
			},
			1,
		);

		const { routes } = createMetricsRoutes({ registry: prometheusRegistry });

		const response = await routes['/metrics'](metricsRequest());

		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
		expect(await response.text()).toContain('http_requests_total');
	});

	test('hides metrics in staging unless METRICS_TOKEN is presented', async () => {
		const previousEnv = process.env.APP_ENV;

		const previousToken = process.env.METRICS_TOKEN;

		process.env.APP_ENV = 'staging';
		delete process.env.METRICS_TOKEN;

		try {
			const { routes } = createMetricsRoutes({ registry: prometheusRegistry });

			expect((await routes['/metrics'](metricsRequest())).status).toBe(404);
		} finally {
			restoreEnvVar('APP_ENV', previousEnv);
			restoreEnvVar('METRICS_TOKEN', previousToken);
		}
	});

	test('hides metrics in production unless METRICS_TOKEN is presented', async () => {
		const previousEnv = process.env.APP_ENV;

		const previousToken = process.env.METRICS_TOKEN;

		process.env.APP_ENV = 'production';
		delete process.env.METRICS_TOKEN;

		try {
			const { routes } = createMetricsRoutes({ registry: prometheusRegistry });

			const response = await routes['/metrics'](metricsRequest());

			expect(response.status).toBe(404);
		} finally {
			restoreEnvVar('APP_ENV', previousEnv);
			restoreEnvVar('METRICS_TOKEN', previousToken);
		}
	});

	test('requires a matching bearer token when METRICS_TOKEN is set', async () => {
		const previousToken = process.env.METRICS_TOKEN;

		process.env.METRICS_TOKEN = 'metrics-secret';

		try {
			const { routes } = createMetricsRoutes({ registry: prometheusRegistry });

			expect((await routes['/metrics'](metricsRequest())).status).toBe(404);
			expect(
				(await routes['/metrics'](metricsRequest({ authorization: 'Bearer wrong-secret' }))).status,
			).toBe(404);
			expect(
				(await routes['/metrics'](metricsRequest({ authorization: 'Bearer metrics-secret' })))
					.status,
			).toBe(200);
		} finally {
			restoreEnvVar('METRICS_TOKEN', previousToken);
		}
	});
});

test('unauthorized scrapes never start an opted-in Redis collection', async () => {
	const previousToken = process.env.METRICS_TOKEN;

	process.env.METRICS_TOKEN = 'fixture-token';
	let connections = 0;

	const server = Bun.listen({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			open() {
				connections++;
			},
			data() {},
		},
	});

	try {
		const { routes } = createMetricsRoutes({
			queue: { redisUrl: `redis://127.0.0.1:${server.port}`, timeoutMs: 50 },
		});

		expect((await routes['/metrics'](metricsRequest())).status).toBe(404);
		expect(connections).toBe(0);
	} finally {
		server.stop(true);
		restoreEnvVar('METRICS_TOKEN', previousToken);
	}
});

test('outbox failure preserves HTTP metrics and exposes failure rather than empty delivery counts', async () => {
	const previousToken = process.env.METRICS_TOKEN;

	process.env.METRICS_TOKEN = 'fixture-token';
	let calls = 0;

	try {
		const { routes } = createMetricsRoutes({
			outbox: {
				async observeReadOnly() {
					calls++;
					throw new Error('secret database detail');
				},
			},
		});

		expect((await routes['/metrics'](metricsRequest())).status).toBe(404);
		expect(calls).toBe(0);
		const response = await routes['/metrics'](
			metricsRequest({ authorization: 'Bearer fixture-token' }),
		);

		const body = await response.text();

		expect(body).toContain('http_requests_total');
		expect(body).toContain('strata_outbox_collector_success 0');
		expect(body).not.toContain('strata_outbox_deliveries_sample');
		expect(body).not.toContain('secret database detail');
		expect(calls).toBe(1);
	} finally {
		restoreEnvVar('METRICS_TOKEN', previousToken);
	}
});

test('a queue worker reports its Redis outages, nothing before it is acquired, and a failed read', async () => {
	const authorization = { production: false };

	const scrape = async (connectionMetrics: () => ReturnType<typeof snapshot>) =>
		(
			await createMetricsRoutes({ authorization, queueWorker: { connectionMetrics } }).routes[
				'/metrics'
			](metricsRequest())
		).text();

	const snapshot = (): { outages: number; unavailable: boolean } | undefined => ({
		outages: 3,
		unavailable: true,
	});

	expect(await scrape(snapshot)).toContain(
		[
			'# HELP strata_queue_worker_redis_outages_total Redis connection outages this worker observed.',
			'# TYPE strata_queue_worker_redis_outages_total counter',
			'strata_queue_worker_redis_outages_total 3',
			'# HELP strata_queue_worker_redis_unavailable Whether this worker has lost its Redis connection now.',
			'# TYPE strata_queue_worker_redis_unavailable gauge',
			'strata_queue_worker_redis_unavailable 1',
			'',
		].join('\n'),
	);
	expect(await scrape(() => ({ outages: 0, unavailable: false }))).toContain(
		'strata_queue_worker_redis_outages_total 0\n',
	);
	expect(await scrape(() => ({ outages: 0, unavailable: false }))).toContain(
		'strata_queue_worker_redis_unavailable 0\n',
	);

	const before = await scrape(() => undefined);

	expect(before).not.toContain('strata_queue_worker');

	const failed = 'strata_queue_worker_collector_success 0\n';

	for (const broken of [
		() => {
			throw new Error('worker gone');
		},
		() => ({ outages: -1, unavailable: false }),
		() => ({ outages: 1.5, unavailable: false }),
		() => ({ outages: 1, unavailable: 'no' as unknown as boolean }),
	]) {
		const text = await scrape(broken);

		expect(text).toContain(failed);
		expect(text).not.toContain('strata_queue_worker_redis');
	}
});

test('invalid SQL options fail before I/O', () => {
	const observeReadOnly: FailedJobObservation = async () => {
		throw Error('Unused.');
	};

	expect(() => createMetricsRoutes({ outbox: { sampleLimit: 0, observeReadOnly } })).toThrow();
	expect(() => createMetricsRoutes({ failedJobs: { observeReadOnly, timeoutMs: 0 } })).toThrow();
});

test('a hanging source reports 0, hides no other and starts once for concurrent scrapes', async () => {
	let collections = 0;

	const { routes } = createMetricsRoutes({
		authorization: { production: false },
		failedJobs: {
			timeoutMs: 20,
			observeReadOnly() {
				collections++;

				return new Promise<never>(() => {});
			},
		},
		queueWorker: { connectionMetrics: () => ({ outages: 2, unavailable: false }) },
	});

	const bodies = await Promise.all(
		Array.from({ length: 5 }, async () => (await routes['/metrics'](metricsRequest())).text()),
	);

	expect(collections).toBe(1);
	for (const body of bodies) {
		expect(body).toContain('strata_queue_failed_job_collector_success 0');
		expect(body).toContain('strata_queue_worker_redis_outages_total 2');
	}
});
