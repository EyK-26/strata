import assert from 'node:assert/strict';

import { createMetricsRoutes } from '@getstrata/bootstrap/metricsRoutes';
import { PrometheusRegistry } from '@getstrata/core/metrics/prometheus';

const { REHEARSAL_METRICS_TOKEN, REHEARSAL_REDIS_URL, REHEARSAL_QUEUE_PREFIX, PORT } = process.env;

assert.ok(REHEARSAL_METRICS_TOKEN && REHEARSAL_REDIS_URL && REHEARSAL_QUEUE_PREFIX && PORT);
const registry = new PrometheusRegistry();

const metrics = createMetricsRoutes({
	registry,
	authorization: { production: true, token: REHEARSAL_METRICS_TOKEN },
	queue: {
		redisUrl: REHEARSAL_REDIS_URL,
		queueKeys: [
			`${REHEARSAL_QUEUE_PREFIX}:high`,
			`${REHEARSAL_QUEUE_PREFIX}:default`,
			`${REHEARSAL_QUEUE_PREFIX}:low`,
		],
		timeoutMs: 200,
	},
});

const server = Bun.serve({
	hostname: '127.0.0.1',
	port: Number(PORT),
	routes: metrics,
	fetch: () => new Response(null, { status: 404 }),
});

process.once('SIGTERM', () => void server.stop());
