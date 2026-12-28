import type { Server } from 'bun';

import { createMetricsRoutes } from '#bootstrap/metricsRoutes';
import { resolveEnv } from '#core/config/envSchema';
import { resolveShutdownTimeoutMs, resolveSupervisorPid } from '#core/lifecycle/gracefulShutdown';
import { queueEnvSchema, resolveQueueRuntimeConfig } from '#core/queue/queueConfig';
import { isProductionEnv } from '#core/runtime/appEnv';

import { loadApplication } from './loadApplication.ts';
import { type LongCommandProcess, runLongCommand, stopApplication } from './longCommand';
import type { QueueCommandApplication } from './queueFailed';
import type { CommandInput, StrataAppConfig } from './types.ts';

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
	const { routes } = createMetricsRoutes({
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

function runQueueWorkerCommand(
	options: LongCommandProcess & {
		readonly boot: QueueWorkerBoot;
		/** The environment the command was started with; selects the opt-in metrics listener. */
		readonly environment?: Environment;
	},
): Promise<void> {
	let app: QueueCommandApplication | undefined;

	let metricsServer: Server<undefined> | undefined;

	return runLongCommand('queue:work', {
		...options,
		ownerTimeoutMs: () => app?.config?.shutdownTimeoutMs,
		work: async (stopping) => {
			// An invalid listener setting fails before boot, so nothing is opened.
			const metrics = resolveQueueMetricsListener(options.environment ?? {});

			app = await options.boot();

			if (stopping.aborted) {
				return;
			}

			const { worker } = app;

			if (!worker) {
				throw new Error('Queue boot must configure an application-owned worker transport.');
			}

			if (metrics) {
				const appKeyPrefix = app.config?.appKeyPrefix;

				const queueKeys = appKeyPrefix
					? resolveQueueRuntimeConfig({ ...options.environment, APP_KEY_PREFIX: appKeyPrefix })
							.queueKeys
					: metrics.queueKeys;

				metricsServer = serveQueueMetrics({ ...metrics, queueKeys }, app);
				console.log(`[queue:work] Serving metrics at ${new URL('/metrics', metricsServer.url)}`);
			}

			// The command waits for `start()`, which also reports how the worker stopped.
			stopping.addEventListener('abort', () => void worker.stop().catch(() => {}));
			console.log('[queue:work] Starting Redis queue polling; idle until jobs are available.');
			await worker.start();
		},
		// Metrics stay up while the worker drains and close after the application.
		close: async () => {
			try {
				if (app) {
					await stopApplication(app.application);
				}
			} finally {
				await metricsServer?.stop(true);
			}
		},
	});
}

const run = (app: StrataAppConfig, { environment }: CommandInput): Promise<void> =>
	runQueueWorkerCommand({
		timeoutMs: resolveShutdownTimeoutMs(environment),
		environment,
		supervisorPid: resolveSupervisorPid(environment, process.ppid),
		boot: async () => (await loadApplication(app)).boot({ mode: 'worker', environment }),
	});

export { resolveQueueMetricsListener, run, runQueueWorkerCommand };
