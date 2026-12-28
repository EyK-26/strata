import type { TransportDefinition } from '../contracts/application';
import { appLogger, type LogWriter, runWithLogger } from '../logging/logger';

import type { JobRegistry } from './jobRegistry';
import {
	DEFAULT_QUEUE_RETRY_POLICY,
	DEFAULT_QUEUE_RUNTIME_CONFIG,
	type QueueRetryPolicy,
	type QueueRuntimeConfig,
	snapshotQueueConcurrency,
	snapshotQueueRetryPolicy,
	snapshotQueueRuntimeConfig,
} from './queueConfig';
import { createQueueWorker } from './queueFactory';
import type { StreamWorkerServices } from './redisStreamsWorker';

/** Process-local Redis outage observations of a worker. */
interface QueueWorkerConnectionMetrics {
	/** Outages since the worker was created: a connection was lost, or work refused for a time. */
	readonly outages: number;
	/** Whether the worker is currently waiting for Redis to return. */
	readonly unavailable: boolean;
}

interface QueueWorkerAdapter {
	requestStop(): void;
	run(): Promise<void>;
	processNext?(): Promise<boolean>;
	close(): void | Promise<void>;
	connectionMetrics?(): QueueWorkerConnectionMetrics;
}

interface QueueWorkerTransport {
	readonly transport: TransportDefinition;
	/** Begin polling after the owning application is ready. Actual settlement is retained for drain. */
	start(): Promise<void>;
	/** Stop taking jobs; settles once the jobs in hand have ended. The application keeps running. */
	stop(): Promise<void>;
	/** Admit one bounded poll with the same transport owner and drain barrier. */
	processNext(): Promise<boolean>;
	/**
	 * A snapshot of the owned worker's Redis outage observations, for a metrics collector.
	 * Undefined before the application acquires the worker, or for an adapter without them.
	 */
	connectionMetrics(): QueueWorkerConnectionMetrics | undefined;
}

function createQueueWorkerTransport(options: {
	readonly redisUrl: string;
	readonly logger?: LogWriter;
	readonly registry: JobRegistry | (() => JobRegistry);
	readonly queueServices: StreamWorkerServices;
	readonly name?: string;
	readonly runtime?: QueueRuntimeConfig;
	readonly retryPolicy?: QueueRetryPolicy;
	readonly concurrency?: number;
	readonly createWorker?: (
		redisUrl: string,
		services: StreamWorkerServices,
		registry: JobRegistry,
	) => QueueWorkerAdapter;
}): QueueWorkerTransport {
	const runtime = snapshotQueueRuntimeConfig(options.runtime ?? DEFAULT_QUEUE_RUNTIME_CONFIG);

	const retryPolicy = snapshotQueueRetryPolicy(options.retryPolicy ?? DEFAULT_QUEUE_RETRY_POLICY);

	const concurrency = snapshotQueueConcurrency(
		options.concurrency === undefined ? (runtime.concurrency ?? 1) : options.concurrency,
	);

	const { redisUrl, queueServices } = options;

	const registrySource = options.registry;

	const createWorker =
		options.createWorker ??
		((url, services, registry) =>
			createQueueWorker(url, services, registry, { runtime, retryPolicy, concurrency }));

	const name = options.name ?? 'queue.worker';

	let worker: QueueWorkerAdapter | undefined;

	let running: Promise<void> | undefined;

	let stopping = false;

	let acquired = false;

	const active = new Set<Promise<unknown>>();

	function track<T>(promise: Promise<T>): Promise<T> {
		active.add(promise);
		void promise.finally(() => active.delete(promise)).catch(() => {});

		return promise;
	}

	return Object.freeze<QueueWorkerTransport>({
		transport: {
			name,
			async setup(scope) {
				await scope.acquire({
					name,
					open: () => {
						try {
							worker = createWorker(
								redisUrl,
								queueServices,
								typeof registrySource === 'function' ? registrySource() : registrySource,
							);
							acquired = true;

							return { ok: true, value: worker };
						} catch (error) {
							// A throwing custom factory may have acquired native state without returning its handle.
							return { ok: false, error, disposition: 'unknown' };
						}
					},
					stop: (value) => {
						stopping = true;
						value.requestStop();
					},
					drain: async () => {
						while (active.size) {
							await Promise.allSettled([...active]);
						}
					},
					close: async (value) => {
						await value.close();
						acquired = false;
					},
				});
			},
		},
		start() {
			if (running) {
				return running;
			}

			if (!worker || !acquired || stopping || active.size) {
				return Promise.reject(new Error('Queue worker is not available for admission.'));
			}

			const selected = worker;

			running = track(
				Promise.resolve().then(() =>
					runWithLogger(options.logger ?? appLogger, () => selected.run()),
				),
			);
			void running.catch(() => {});

			return running;
		},
		async stop() {
			if (!stopping) {
				stopping = true;
				worker?.requestStop();
			}

			await running;
		},
		processNext() {
			if (!worker || !acquired || stopping || running || active.size) {
				return Promise.reject(new Error('Queue worker is not available for bounded admission.'));
			}

			const selected = worker;

			if (!selected.processNext) {
				return Promise.reject(new Error('Queue worker does not support bounded polling.'));
			}

			const poll = selected.processNext.bind(selected);

			return track(
				Promise.resolve().then(() => runWithLogger(options.logger ?? appLogger, () => poll())),
			);
		},
		connectionMetrics() {
			const metrics = worker?.connectionMetrics?.();

			return metrics
				? Object.freeze({ outages: metrics.outages, unavailable: metrics.unavailable })
				: undefined;
		},
	});
}

/**
 * The worker's Redis outage observations in the Prometheus text format. Process-local: scrape
 * each worker; sum the counter's rate across them.
 */
function renderQueueWorkerMetrics(metrics: QueueWorkerConnectionMetrics): string {
	const { outages, unavailable } = metrics;

	if (!Number.isSafeInteger(outages) || outages < 0 || typeof unavailable !== 'boolean') {
		throw new TypeError('Invalid queue worker metrics snapshot.');
	}

	return [
		'# HELP strata_queue_worker_redis_outages_total Redis outages this worker observed: connection lost, or work refused for a time.',
		'# TYPE strata_queue_worker_redis_outages_total counter',
		`strata_queue_worker_redis_outages_total ${outages}`,
		'# HELP strata_queue_worker_redis_unavailable Whether this worker waits for Redis now: connection lost, or work refused for a time.',
		'# TYPE strata_queue_worker_redis_unavailable gauge',
		`strata_queue_worker_redis_unavailable ${unavailable ? 1 : 0}`,
		'',
	].join('\n');
}

export type { QueueWorkerConnectionMetrics, QueueWorkerTransport };
export { createQueueWorkerTransport, renderQueueWorkerMetrics };
