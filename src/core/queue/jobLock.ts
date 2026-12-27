import { createMemoryLocks, createRedisLocks, withLock } from '../cache/lock';
import type { CacheStore } from '../cache/store';
import { createRedisCommandChannel } from '../runtime/redisCommandChannel';

import { DEFAULT_QUEUE_COMMAND_TIMEOUT_MS } from './queueConfig';

/** The locks of `withoutOverlapping`, which a cache flush does not touch. */
export interface JobLock extends Pick<CacheStore, 'lock'> {
	close(): void;
}

/**
 * Job locks in Redis when it is configured, so they hold across every worker of the application.
 * Without Redis one process runs the jobs, and holds their locks.
 */
export function createJobLock(
	options: Readonly<{ redisUrl?: string; app: string; commandTimeoutMs?: number }>,
): JobLock {
	const redisUrl = options.redisUrl?.trim();

	if (!redisUrl) {
		const locks = createMemoryLocks();

		return { lock: (key, leaseMs, work) => withLock(locks, key, leaseMs, work), close() {} };
	}

	const channel = createRedisCommandChannel({
		redisUrl,
		timeoutMs: options.commandTimeoutMs ?? DEFAULT_QUEUE_COMMAND_TIMEOUT_MS,
		deadlineError: () => new Error('Redis job lock command deadline exceeded.'),
		closedError: () => new Error('Job locks are closed.'),
	});

	const locks = createRedisLocks(channel, `${options.app}:job-lock:`);

	return {
		lock: (key, leaseMs, work) => withLock(locks, key, leaseMs, work),
		close: () => channel.close(),
	};
}
