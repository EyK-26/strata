import { namespacedRedisKey } from '../runtime/appKeyPrefix';

import type { QueuePriority } from './index';

function queueDefaultKey(): string {
	return namespacedRedisKey('queue:default');
}

function queueHighKey(): string {
	return namespacedRedisKey('queue:high');
}

function queueLowKey(): string {
	return namespacedRedisKey('queue:low');
}

const QUEUE_DEFAULT_KEY = 'strata:queue:default';

const QUEUE_HIGH_KEY = 'strata:queue:high';

const QUEUE_LOW_KEY = 'strata:queue:low';

function defaultQueueKeys(): readonly [string, string, string] {
	return [queueHighKey(), queueDefaultKey(), queueLowKey()];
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
