import type { QueuePriority } from './index';
import { DEFAULT_QUEUE_RUNTIME_CONFIG } from './queueConfig';

function defaultQueueKeys(): readonly [string, string, string] {
	return DEFAULT_QUEUE_RUNTIME_CONFIG.queueKeys;
}

function queueKeyForPriority(
	priority: QueuePriority = 'default',
	keys: readonly [string, string, string] = defaultQueueKeys(),
): string {
	return priority === 'high' ? keys[0] : priority === 'low' ? keys[2] : keys[1];
}

function streamQueueKey(queueKey: string): string {
	return `${queueKey}:stream`;
}

/**
 * Names one stored entry of a queue. Deliveries of the same entry share it, so the job fails once
 * however often the entry is delivered; a replay is a new entry, even with the same job id.
 */
function streamDeliveryKey(queueKey: string, entryId: string, jobId: string): string {
	return new Bun.CryptoHasher('sha256')
		.update(JSON.stringify([streamQueueKey(queueKey), entryId, jobId]))
		.digest('hex');
}

// A failed inline job can later be replayed by Streams in the same application.
function createQueueJobId(queueKey: string): string {
	return `${streamQueueKey(queueKey)}/${crypto.randomUUID()}`;
}

export {
	createQueueJobId,
	defaultQueueKeys,
	queueKeyForPriority,
	streamDeliveryKey,
	streamQueueKey,
};
