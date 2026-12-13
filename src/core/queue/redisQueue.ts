import { RedisClient } from 'bun';

import {
	DEFAULT_QUEUE_RUNTIME_CONFIG,
	type QueueRuntimeConfig,
	snapshotQueueRuntimeConfig,
} from './queueConfig';
import { readStreamQueueDepth } from './redisStreams';

async function countPendingQueueJobs(
	redisUrl: string,
	config: QueueRuntimeConfig = DEFAULT_QUEUE_RUNTIME_CONFIG,
): Promise<number> {
	const { queueKeys } = snapshotQueueRuntimeConfig(config);

	const client = new RedisClient(redisUrl);

	try {
		const counts = await Promise.all(queueKeys.map((key) => readStreamQueueDepth(client, key)));

		return counts.reduce((total, count) => total + count, 0);
	} finally {
		client.close();
	}
}

export { countPendingQueueJobs };
export { parseQueueJobEnvelope, type QueueJobEnvelope } from './jobRunner';
export {
	QUEUE_DEFAULT_KEY,
	QUEUE_HIGH_KEY,
	QUEUE_LOW_KEY,
	queueKeyForPriority,
} from './redisQueueKeys';
export type { StreamReservation, StreamsEnqueueOptions } from './redisStreams';
export {
	ensureStreamGroup,
	readStreamQueueDepth,
	RedisStreamsQueue,
	RedisStreamsWorker,
	reserveStreamJob,
	STREAM_GROUP,
	streamDeadLetterKey,
	streamQueueKey,
	streamRetryKey,
	updateStreamReservation,
} from './redisStreams';
