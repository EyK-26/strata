/** Compiled by the type check; never executed. */
import {
	type QueueConfig,
	type QueueRetryPolicy,
	resolveQueueConfig,
} from '#core/queue/queueConfig';

export function queuePolicyContract(): QueueRetryPolicy {
	const configuration: Readonly<QueueConfig> = resolveQueueConfig({
		QUEUE_DRIVER: 'sync',
		QUEUE_MAX_ATTEMPTS: '3',
		QUEUE_BACKOFF_MS: '0',
	});

	const policy: QueueRetryPolicy = configuration;

	// @ts-expect-error A resolved retry policy cannot be changed.
	policy.maxAttempts = 1;

	return policy;
}
