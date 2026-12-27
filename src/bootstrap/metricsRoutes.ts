import { timingSafeEqual } from 'node:crypto';

import {
	type DatabasePoolMetrics,
	renderDatabasePoolMetrics,
} from '#core/database/acquisitionMetrics';
import { NotFoundError } from '#core/errors/http';
import { type OutboxMetricsCollector, renderOutboxMetrics } from '#core/events/outbox/index';
import { errorResponse } from '#core/http/response';
import { PrometheusRegistry } from '#core/metrics/prometheus';
import {
	type FailedJobMetricsCollector,
	readRedisQueueSnapshot,
	type RedisQueueSnapshotOptions,
	renderFailedJobMetrics,
	renderRedisQueueMetrics,
} from '#core/queue/queueMetrics';
import {
	type QueueWorkerTransport,
	renderQueueWorkerMetrics,
} from '#core/queue/queueWorkerTransport';
import { isProductionEnv } from '#core/runtime/appEnv';
import { renderTracingMetrics, type TracingRuntime } from '#core/tracing/tracingMiddleware';

import type {
	AccountMailDispatchSnapshot,
	ObservedAccountMailDispatcher,
} from './auth/accountWorkflows';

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
	/** Borrowed process-local pool observations; scraping never acquires SQL authority. */
	databasePools?: Pick<DatabasePoolMetrics, 'snapshot'>;
	/** Explicit global failed-job observation; caller owns collector shutdown. */
	failedJobs?: Pick<FailedJobMetricsCollector, 'collect'>;
	/** Process-local account mail: what is waiting or being sent, its limit and what was dropped. */
	accountMail?: Pick<ObservedAccountMailDispatcher, 'snapshot'>;
	/** This process's queue worker: its Redis outage count and current availability. */
	queueWorker?: Pick<QueueWorkerTransport, 'connectionMetrics'>;
}

function renderAccountMailMetrics({
	pending,
	maxPending,
	dropped,
}: AccountMailDispatchSnapshot): string {
	return [
		'# HELP strata_account_mail_pending Account mails waiting or being sent in this process.',
		'# TYPE strata_account_mail_pending gauge',
		`strata_account_mail_pending ${pending}`,
		'# HELP strata_account_mail_max_pending Account mails this process holds before it drops new ones.',
		'# TYPE strata_account_mail_max_pending gauge',
		`strata_account_mail_max_pending ${maxPending}`,
		'# HELP strata_account_mail_dropped_total Account mails dropped because the process held too many.',
		'# TYPE strata_account_mail_dropped_total counter',
		`strata_account_mail_dropped_total ${dropped}`,
		'',
	].join('\n');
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
			!options.databasePools &&
			!options.failedJobs &&
			!options.accountMail &&
			!options.queueWorker
		) {
			return Promise.resolve('');
		}

		const failure = (
			name:
				| 'queue'
				| 'outbox'
				| 'tracing'
				| 'database_pool'
				| 'queue_failed_job'
				| 'account_mail'
				| 'queue_worker',
		) =>
			`# HELP strata_${name}_collector_success Whether the configured ${name} collection succeeded.\n# TYPE strata_${name}_collector_success gauge\nstrata_${name}_collector_success 0\n`;

		const { tracing, databasePools, accountMail, queueWorker } = options;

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
			accountMail
				? Promise.resolve()
						.then(() => renderAccountMailMetrics(accountMail.snapshot()))
						.catch(() => failure('account_mail'))
				: Promise.resolve(''),
			queueWorker
				? Promise.resolve()
						.then(() => queueWorker.connectionMetrics())
						// Before the application acquires its worker there is nothing to report.
						.then((snapshot) => (snapshot ? renderQueueWorkerMetrics(snapshot) : ''))
						.catch(() => failure('queue_worker'))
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
				return errorResponse(new NotFoundError(), request, false);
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
