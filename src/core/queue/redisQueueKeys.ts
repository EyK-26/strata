import type { QueuePriority } from './index';
import { DEFAULT_QUEUE_RUNTIME_CONFIG } from './queueConfig';

const [QUEUE_HIGH_KEY, QUEUE_DEFAULT_KEY, QUEUE_LOW_KEY] = DEFAULT_QUEUE_RUNTIME_CONFIG.queueKeys;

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

// A failed inline job can later be replayed by Streams in the same application.
function createQueueJobId(queueKey: string): string {
	return `${streamQueueKey(queueKey)}/${crypto.randomUUID()}`;
}

export {
	createQueueJobId,
	defaultQueueKeys,
	QUEUE_DEFAULT_KEY,
	QUEUE_HIGH_KEY,
	QUEUE_LOW_KEY,
	queueKeyForPriority,
	streamQueueKey,
};
