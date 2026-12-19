import { createMetricsRoutes } from '@getstrata/bootstrap/metricsRoutes';
import { resolveEnv } from '@getstrata/core/config/envSchema';
import {
	installGracefulShutdownSignals,
	LifecycleCoordinator,
} from '@getstrata/core/lifecycle/gracefulShutdown';
import { queueEnvSchema, resolveQueueRuntimeConfig } from '@getstrata/core/queue/queueConfig';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';
import type { Server } from 'bun';

import type { QueueCommandApplication } from './queueFailed';

type QueueWorkerBoot = () => QueueCommandApplication | Promise<QueueCommandApplication>;

type Environment = Readonly<Record<string, string | undefined>>;

interface QueueMetricsListener {
	readonly hostname: string;
	readonly port: number;
	readonly token?: string;
	readonly production: boolean;
	readonly redisUrl?: string;
	readonly queueKeys: readonly [string, string, string];
}

/**
 * The opt-in `/metrics` listener that `QUEUE_METRICS_PORT` enables, or undefined when it is
 * unset. It binds to loopback unless `QUEUE_METRICS_HOST` names another address, and follows the
 * HTTP application's `METRICS_TOKEN` rule, which production requires.
 */
function resolveQueueMetricsListener(environment: Environment): QueueMetricsListener | undefined {
	if (!environment.QUEUE_METRICS_PORT?.trim()) {
		return undefined;
	}

	const { QUEUE_METRICS_PORT } = resolveEnv(
		{ QUEUE_METRICS_PORT: { ...queueEnvSchema.QUEUE_METRICS_PORT, required: true } },
		environment,
	);

	const hostname = environment.QUEUE_METRICS_HOST?.trim() || '127.0.0.1';

	if (!/^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\]|[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*)$/.test(hostname)) {
		throw new Error('QUEUE_METRICS_HOST must be a host name or IP address.');
	}

	const token = environment.METRICS_TOKEN?.trim() || undefined;

	const production = isProductionEnv(environment);

	if (production && !token) {
		throw new Error('QUEUE_METRICS_PORT requires METRICS_TOKEN in production.');
	}

	return Object.freeze({
		hostname: hostname.replace(/^\[(.*)\]$/, '$1'),
		port: QUEUE_METRICS_PORT,
		...(token ? { token } : {}),
		production,
		redisUrl: environment.REDIS_URL?.trim() || undefined,
		queueKeys: resolveQueueRuntimeConfig(environment).queueKeys,
	});
}

/** Serves worker liveness and protected metrics on an opt-in listener. */
function serveQueueMetrics(
	listener: QueueMetricsListener,
	application: QueueCommandApplication,
): Server<undefined> {
	const routes = createMetricsRoutes({
		authorization: { token: listener.token, production: listener.production },
		...(listener.redisUrl
			? { queue: { redisUrl: listener.redisUrl, queueKeys: listener.queueKeys } }
			: {}),
		queueWorker: { connectionMetrics: () => application.worker?.connectionMetrics?.() },
	});

	return Bun.serve({
		hostname: listener.hostname,
		port: listener.port,
		fetch: async (request) => {
			const path = new URL(request.url).pathname;

			if (path === '/live' && (request.method === 'GET' || request.method === 'HEAD')) {
				return new Response(request.method === 'HEAD' ? null : 'ok', {
					headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' },
				});
			}

			if (request.method !== 'GET' || path !== '/metrics') {
				return new Response('Not Found', { status: 404 });
			}

			const response = await routes['/metrics'](request);

			// The route answers 404 only to a refused credential, which hides it on an application's
			// public port. This listener serves nothing else, so it says what the scraper must send.
			return response.status === 404
				? new Response('Unauthorized', {
						status: 401,
						headers: { 'www-authenticate': 'Bearer', 'cache-control': 'no-store' },
					})
				: response;
		},
	});
}

async function runQueueWorkerCommand(options: {
	boot: QueueWorkerBoot;
	lifecycle?: LifecycleCoordinator;
	timeoutMs?: number;
	/** The environment the command was started with; selects the opt-in metrics listener. */
	environment?: Environment;
	/**
	 * The process whose loss, even by SIGKILL, stops the command gracefully, as on SIGTERM:
	 * normally the package runner that started it (`resolveSupervisorPid`).
	 */
	supervisorPid?: number;
}): Promise<void> {
	// An invalid listener setting fails before boot, so nothing is opened.
	const metrics = resolveQueueMetricsListener(options.environment ?? {});

	let metricsServer: Server<undefined> | undefined;

	let application: QueueCommandApplication | undefined;

	const lifecycle =
		options.lifecycle ??
		new LifecycleCoordinator({
			timeoutMs: options.timeoutMs,
			ownerTimeoutMs: () => application?.config?.shutdownTimeoutMs,
		});

	if (lifecycle.isShuttingDown) {
		throw new Error('Cannot start a worker during shutdown.');
	}

	let booting: Promise<unknown> | undefined;

	let stopping = false;

	const name = `queue:${crypto.randomUUID()}`;

	lifecycle.register(
		`${name}:stop`,
		() => {
			stopping = true;

			return application?.application.stop().then((result) => {
				if (!result.successful) {
					throw new Error('Queue application shutdown did not complete cleanly.');
				}
			});
		},
		'stop',
	);
	lifecycle.register(
		`${name}:drain`,
		async () => {
			// Completion, including failed startup/run, means no admitted worker remains.
			await booting?.catch(() => {});
		},
		'drain',
	);
	lifecycle.register(
		`${name}:flush`,
		async () => {
			// Canonical application owns provider flushing.
		},
		'flush',
	);
	lifecycle.register(
		`${name}:close`,
		async () => {
			const result = await application?.application.stop();

			if (result && !result.successful) {
				throw new Error('Queue application shutdown did not complete cleanly.');
			}
		},
		'close',
	);
	// Metrics stay up while the worker drains and close after the application.
	lifecycle.register(
		`${name}:metrics`,
		async () => {
			await metricsServer?.stop(true);
		},
		'close',
	);
	const uninstall = installGracefulShutdownSignals(undefined, lifecycle, {
		supervisorPid: options.supervisorPid,
	});

	let failure: unknown;

	let failed = false;

	try {
		booting = (async () => {
			application = await options.boot();
		})();
		await booting;

		if (!stopping && !lifecycle.isShuttingDown) {
			if (!application) {
				throw new Error('Queue boot did not return its application.');
			}

			if (!application.worker) {
				throw new Error('Queue boot must configure an application-owned worker transport.');
			}

			if (metrics) {
				const appKeyPrefix = application.config?.appKeyPrefix;

				const queueKeys = appKeyPrefix
					? resolveQueueRuntimeConfig({ ...options.environment, APP_KEY_PREFIX: appKeyPrefix })
							.queueKeys
					: metrics.queueKeys;

				metricsServer = serveQueueMetrics({ ...metrics, queueKeys }, application);
				console.log(`[queue:work] Serving metrics at ${new URL('/metrics', metricsServer.url)}`);
			}

			console.log('[queue:work] Starting Redis queue polling; idle until jobs are available.');
			await application.worker.start();
		}
	} catch (error) {
		failed = true;
		failure = error;
	}
	try {
		const result = await lifecycle.shutdown('WORKER_FINISHED');

		if (!result.successful) {
			throw new AggregateError(
				[...(failed ? [failure] : []), ...result.errors.map((entry) => entry.error)],
				'Queue startup/runtime or shutdown failed.',
			);
		}

		if (failed) {
			throw failure;
		}
	} finally {
		uninstall();
	}
}

export type { QueueMetricsListener, QueueWorkerBoot };
export { resolveQueueMetricsListener, runQueueWorkerCommand };
