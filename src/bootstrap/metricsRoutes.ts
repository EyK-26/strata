import { timingSafeEqual } from 'node:crypto';

import {
	type DatabasePoolMetrics,
	renderDatabasePoolMetrics,
} from '#core/database/acquisitionMetrics';
import { NotFoundError } from '#core/errors/http';
import {
	createOutboxMetricsCollector,
	type OutboxMetricsOptions,
	renderOutboxMetrics,
} from '#core/events/outbox/index';
import { errorResponse } from '#core/http/response';
import { PrometheusRegistry } from '#core/metrics/prometheus';
import {
	createFailedJobMetricsCollector,
	type FailedJobMetricsOptions,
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
} from './auth/mailDispatcher';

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
	/** Delivery counts, read through the read-only session given here. */
	outbox?: OutboxMetricsOptions;
	/** Read an existing runtime; scraping never initializes tracing or flushes spans. */
	tracing?: Pick<TracingRuntime, 'metrics'>;
	/** Borrowed process-local pool observations; scraping never acquires SQL authority. */
	databasePools?: Pick<DatabasePoolMetrics, 'snapshot'>;
	/** The count of failed jobs, read through the read-only session given here. */
	failedJobs?: FailedJobMetricsOptions;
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

/** A source that cannot be read says so about itself and hides no other. */
function guarded(name: string, collect: () => string | Promise<string>): () => Promise<string> {
	return () =>
		Promise.resolve()
			.then(collect)
			.catch(
				() =>
					`# HELP strata_${name}_collector_success Whether the configured ${name} collection succeeded.\n# TYPE strata_${name}_collector_success gauge\nstrata_${name}_collector_success 0\n`,
			);
}

/**
 * The `/metrics` route. `close` waits for the SQL observations it started, after requests have
 * drained and before the database pool closes.
 */
function createMetricsRoutes(options: MetricsRoutesOptions = {}) {
	const registry = options.registry ?? new PrometheusRegistry();

	const { token, production } = options.authorization ?? metricsAuthorization(process.env);

	const authorization = Object.freeze({ token: token?.trim(), production });

	const { tracing, databasePools, accountMail, queueWorker } = options;

	const queue = options.queue ? { ...options.queue } : undefined;

	const outbox = options.outbox ? createOutboxMetricsCollector(options.outbox) : undefined;

	const failedJobs = options.failedJobs
		? createFailedJobMetricsCollector(options.failedJobs)
		: undefined;

	const sources = [
		queue &&
			guarded('queue', async () =>
				renderRedisQueueMetrics(await readRedisQueueSnapshot(queue.redisUrl, queue)),
			),
		outbox && guarded('outbox', async () => renderOutboxMetrics(await outbox.collect())),
		tracing && guarded('tracing', () => renderTracingMetrics(tracing.metrics())),
		databasePools &&
			guarded('database_pool', () => renderDatabasePoolMetrics(databasePools.snapshot())),
		failedJobs &&
			guarded('queue_failed_job', async () => renderFailedJobMetrics(await failedJobs.collect())),
		accountMail && guarded('account_mail', () => renderAccountMailMetrics(accountMail.snapshot())),
		queueWorker &&
			guarded('queue_worker', () => {
				// Before the application acquires its worker there is nothing to report.
				const snapshot = queueWorker.connectionMetrics();

				return snapshot ? renderQueueWorkerMetrics(snapshot) : '';
			}),
	].filter((source) => source !== undefined);

	// One concurrent collection per route instance, including failed/timed-out scrapes.
	let collection: Promise<string> | undefined;

	const collect = (): Promise<string> =>
		(collection ??= Promise.all(sources.map((source) => source()))
			.then((parts) => parts.join(''))
			.finally(() => {
				collection = undefined;
			}));

	return {
		routes: {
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
		},
		async close(): Promise<void> {
			await Promise.all([outbox?.close(), failedJobs?.close()]);
		},
	};
}

export type { MetricsRoutesOptions };
export { createMetricsRoutes };
