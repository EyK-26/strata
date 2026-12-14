import { timingSafeEqual } from 'node:crypto';

import {
	type DatabasePoolMetrics,
	renderDatabasePoolMetrics,
	renderTransactionAcquisitionMetrics,
	type TransactionAcquisitionMetrics,
} from '@getstrata/core/database/acquisitionMetrics';
import { type OutboxMetricsCollector, renderOutboxMetrics } from '@getstrata/core/events/outbox';
import { PrometheusRegistry } from '@getstrata/core/metrics/prometheus';
import {
	type FailedJobMetricsCollector,
	readRedisQueueSnapshot,
	type RedisQueueSnapshotOptions,
	renderFailedJobMetrics,
	renderRedisQueueMetrics,
} from '@getstrata/core/queue/queueMetrics';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';
import {
	renderTracingMetrics,
	type TracingRuntime,
} from '@getstrata/core/tracing/tracingMiddleware';

function tokensMatch(left: string, right: string): boolean {
	const leftBuffer = Buffer.from(left);

	const rightBuffer = Buffer.from(right);

	if (leftBuffer.length !== rightBuffer.length) {
		return false;
	}

	return timingSafeEqual(leftBuffer, rightBuffer);
}

function authorizeMetrics(
	request: Request,
	policy: Readonly<{ token?: string; production: boolean }>,
): boolean {
	const expected = policy.token;

	const authorization = request.headers.get('authorization') ?? '';

	const presented = authorization.startsWith('Bearer ')
		? authorization.slice('Bearer '.length)
		: '';

	if (expected) {
		return presented.length > 0 && tokensMatch(presented, expected);
	}

	if (policy.production) {
		return false;
	}

	return true;
}

interface MetricsRoutesOptions {
	/** The same application-owned registry used by its HTTP middleware. */
	readonly registry?: PrometheusRegistry;
	/** App configuration copied once when routes are assembled. */
	readonly authorization?: Readonly<{ token?: string; production: boolean }>;
	/** Opt in to shared Redis Streams queue observations; no database or failed-job scan. */
	queue?: RedisQueueSnapshotOptions & { redisUrl: string };
	/** Explicit platform outbox observation; caller owns collector shutdown. */
	outbox?: Pick<OutboxMetricsCollector, 'collect'>;
	/** Read an existing runtime; scraping never initializes tracing or flushes spans. */
	tracing?: Pick<TracingRuntime, 'metrics'>;
	/** Fixed process-local observations; scrape does not reserve a database connection. */
	transactionAcquisition?: Pick<TransactionAcquisitionMetrics, 'snapshot'>;
	/** Borrowed process-local pool observations; scraping never acquires SQL authority. */
	databasePools?: Pick<DatabasePoolMetrics, 'snapshot'>;
	/** Explicit global failed-job observation; caller owns collector shutdown. */
	failedJobs?: Pick<FailedJobMetricsCollector, 'collect'>;
}

function metricsAuthorization(environment: Readonly<Record<string, string | undefined>>) {
	return { token: environment.METRICS_TOKEN, production: isProductionEnv(environment) };
}

function createMetricsRoutes(options: MetricsRoutesOptions = {}) {
	const registry = options.registry ?? new PrometheusRegistry();

	const { token, production } = options.authorization ?? metricsAuthorization(process.env);

	const authorization = Object.freeze({ token: token?.trim(), production });

	// One concurrent collection per route instance, including failed/timed-out scrapes.
	let collection: Promise<string> | undefined;

	const collect = (): Promise<string> => {
		if (
			!options.queue &&
			!options.outbox &&
			!options.tracing &&
			!options.transactionAcquisition &&
			!options.databasePools &&
			!options.failedJobs
		) {
			return Promise.resolve('');
		}

		const failure = (
			name:
				| 'queue'
				| 'outbox'
				| 'tracing'
				| 'database_acquisition'
				| 'database_pool'
				| 'queue_failed_job',
		) =>
			`# HELP strata_${name}_collector_success Whether the configured ${name} collection succeeded.\n# TYPE strata_${name}_collector_success gauge\nstrata_${name}_collector_success 0\n`;

		const { tracing, transactionAcquisition, databasePools } = options;

		collection ??= Promise.all([
			options.queue
				? readRedisQueueSnapshot(options.queue.redisUrl, options.queue)
						.then(renderRedisQueueMetrics)
						.catch(() => failure('queue'))
				: Promise.resolve(''),
			options.outbox
				? Promise.resolve()
						.then(() => options.outbox?.collect())
						.then((snapshot) => (snapshot ? renderOutboxMetrics(snapshot) : ''))
						.catch(() => failure('outbox'))
				: Promise.resolve(''),
			tracing
				? Promise.resolve()
						.then(() => renderTracingMetrics(tracing.metrics()))
						.catch(() => failure('tracing'))
				: Promise.resolve(''),
			transactionAcquisition
				? Promise.resolve()
						.then(() => renderTransactionAcquisitionMetrics(transactionAcquisition.snapshot()))
						.catch(() => failure('database_acquisition'))
				: Promise.resolve(''),
			databasePools
				? Promise.resolve()
						.then(() => renderDatabasePoolMetrics(databasePools.snapshot()))
						.catch(() => failure('database_pool'))
				: Promise.resolve(''),
			options.failedJobs
				? Promise.resolve()
						.then(() => options.failedJobs?.collect())
						.then((snapshot) => (snapshot ? renderFailedJobMetrics(snapshot) : ''))
						.catch(() => failure('queue_failed_job'))
				: Promise.resolve(''),
		])
			.then((parts) => parts.join(''))
			.finally(() => {
				collection = undefined;
			});

		return collection;
	};

	return {
		'/metrics': async (request: Request) => {
			if (!authorizeMetrics(request, authorization)) {
				return new Response('Not Found', { status: 404 });
			}

			return new Response(registry.renderMetrics() + (await collect()), {
				status: 200,
				headers: {
					'content-type': 'text/plain; version=0.0.4; charset=utf-8',
					'cache-control': 'no-store',
				},
			});
		},
	};
}

export type { MetricsRuntime, MetricsRuntimeOptions } from './metricsRuntime';
export { createMetricsRuntime } from './metricsRuntime';
export type { MetricsRoutesOptions };
export { createMetricsRoutes };
