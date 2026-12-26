import { readRedisQueueSnapshot } from '#core/queue/queueMetrics';

import type { QueueRuntimeConfig } from '../../src/core/queue/queueConfig';

/** Unfinished jobs across the three priorities: stream entries and scheduled retries. */
export async function queueDepth(
	redisUrl: string,
	queueKeys: QueueRuntimeConfig['queueKeys'],
): Promise<number> {
	const { priorities } = await readRedisQueueSnapshot(redisUrl, { queueKeys });

	return priorities.reduce((total, row) => total + row.unfinished, 0);
}
