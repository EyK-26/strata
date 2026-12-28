/** Compiled against source and packed package exports; not executed. */
import { createMetricsRoutes, type MetricsRoutesOptions } from '#bootstrap/metricsRoutes';
import { readRedisQueueSnapshot, type RedisQueueSnapshot } from '#core/queue/queueMetrics';

export async function queueMetricsContract(): Promise<void> {
	const options: MetricsRoutesOptions = {
		authorization: { production: false },
		queue: {
			redisUrl: 'redis://localhost',
			queueKeys: ['app:queue:high', 'app:queue:default', 'app:queue:low'],
			timeoutMs: 1000,
		},
	};

	const snapshot: RedisQueueSnapshot = await readRedisQueueSnapshot(
		'redis://localhost',
		options.queue,
	);

	createMetricsRoutes(options);
	const ready: number | null | undefined = snapshot.priorities[0]?.ready;

	// @ts-expect-error Redis URL is mandatory for an opt-in collector.
	createMetricsRoutes({ authorization: { production: false }, queue: { timeoutMs: 1000 } });
	const lateness: number | undefined = snapshot.priorities[0]?.retryActionableLatenessSeconds;

	void lateness;
	void ready;
}
