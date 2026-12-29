/** Compiled by the type check; never executed. */
import { defineApplication } from '#bootstrap/application';
import { createMetricsRoutes, type MetricsRoutesOptions } from '#bootstrap/metricsRoutes';
import { readRedisQueueSnapshot, type RedisQueueSnapshot } from '#core/queue/queueMetrics';

export async function queueMetricsContract(): Promise<void> {
	const options = {
		authorization: { production: false },
		queue: {
			redisUrl: 'redis://localhost',
			queueKeys: ['app:queue:high', 'app:queue:default', 'app:queue:low'],
		},
	} satisfies MetricsRoutesOptions;

	const snapshot: RedisQueueSnapshot = await readRedisQueueSnapshot(options.queue);

	createMetricsRoutes(options);
	const ready: number | null | undefined = snapshot.priorities[0]?.ready;

	createMetricsRoutes({
		authorization: { production: false },
		// @ts-expect-error The keys of the application are mandatory: no other queue is ever read.
		queue: { redisUrl: 'redis://localhost' },
	});
	defineApplication({
		name: 'shop',
		// @ts-expect-error The application decides where its queue is.
		metrics: { queue: { redisUrl: 'redis://localhost' } },
	});
	const lateness: number | undefined = snapshot.priorities[0]?.retryActionableLatenessSeconds;

	void lateness;
	void ready;
}
