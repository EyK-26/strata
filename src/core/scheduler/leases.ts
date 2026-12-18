import { createHash } from 'node:crypto';

import type { RedisClient } from 'bun';

import {
	createRedisCommandChannel,
	type RedisCommandChannel,
} from '../runtime/redisCommandChannel';

import { LEASE_SCRIPT } from './leaseScript.ts';

type SchedulerLease = { taskId: string; occurrenceId: string; token: string };

type SchedulerAcquireOptions = {
	/** Also claim an occurrence recorded as failed (a deliberate operator retry). */
	retryFailed?: boolean;
};

interface SchedulerLeaseStore {
	/**
	 * Claims the occurrence unless another runner holds the task or the occurrence has a
	 * completed or failed record (a failed one only without `retryFailed`).
	 */
	acquire(
		lease: SchedulerLease,
		leaseMs: number,
		options?: SchedulerAcquireOptions,
	): Promise<boolean>;
	renew(lease: SchedulerLease, leaseMs: number): Promise<boolean>;
	complete(lease: SchedulerLease, retentionMs: number): Promise<boolean>;
	/** Records the owned occurrence as failed, so peers skip it, and frees the task. */
	fail(lease: SchedulerLease, retentionMs: number): Promise<boolean>;
	/** Frees an owned occurrence that never started, so another runner may claim it. */
	release(lease: SchedulerLease): Promise<void>;
}

// All keys share a task-specific Cluster slot. Validate types before mutation:
// Lua errors do not roll back earlier commands. No keyspace scans are used.

class RedisSchedulerLeaseStore implements SchedulerLeaseStore {
	get closed(): boolean {
		return this.channel.closed;
	}
	private readonly channel: RedisCommandChannel;
	private readonly namespace: string;
	constructor(options: {
		redisUrl: string;
		namespace: string;
		commandTimeoutMs?: number;
		client?: Pick<RedisClient, 'send'>;
	}) {
		this.namespace = options.namespace.trim();

		if (!this.namespace || this.namespace.length > 512) {
			throw new TypeError('Invalid scheduler namespace.');
		}

		const timeoutMs = options.commandTimeoutMs ?? 1000;

		if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
			throw new RangeError('Invalid scheduler command timeout.');
		}

		this.channel = createRedisCommandChannel({
			redisUrl: options.redisUrl,
			timeoutMs,
			...(options.client === undefined ? {} : { client: options.client }),
			deadlineError: () => new Error('Scheduler store deadline exceeded.'),
			closedError: () => new Error('Scheduler lease store is closed.'),
		});
	}
	private keys(lease: SchedulerLease): string[] {
		const task = createHash('sha256')
			.update(JSON.stringify([this.namespace, lease.taskId]))
			.digest('hex');

		const occurrence = createHash('sha256').update(lease.occurrenceId).digest('hex');

		const prefix = `scheduler:{${task}}`;

		return [
			`${prefix}:active`,
			`${prefix}:occurrence:${occurrence}`,
			`${prefix}:completed:${occurrence}`,
		];
	}
	private async execute(action: string, lease: SchedulerLease, ttl: number): Promise<boolean> {
		if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 2_147_483_647) {
			throw new RangeError('Invalid scheduler TTL.');
		}

		const keys = this.keys(lease);

		// A failed command may already have run: it is never replayed, and its connection retires.
		return this.channel.run(async (client) => {
			const result = await client.send('EVAL', [
				LEASE_SCRIPT,
				'3',
				...keys,
				action,
				lease.token,
				String(ttl),
			]);

			if (result !== 0 && result !== 1) {
				throw new Error('Invalid scheduler store response.');
			}

			return result === 1;
		});
	}
	acquire(lease: SchedulerLease, leaseMs: number, options: SchedulerAcquireOptions = {}) {
		return this.execute(options.retryFailed === true ? 'retry' : 'acquire', lease, leaseMs);
	}
	renew(lease: SchedulerLease, leaseMs: number) {
		return this.execute('renew', lease, leaseMs);
	}
	complete(lease: SchedulerLease, retentionMs: number) {
		return this.execute('complete', lease, retentionMs);
	}
	fail(lease: SchedulerLease, retentionMs: number) {
		return this.execute('fail', lease, retentionMs);
	}
	async release(lease: SchedulerLease) {
		await this.execute('release', lease, 1);
	}
	close(): void {
		this.channel.close();
	}
}

// Explicit one-process mode uses one high-water mark per registered task rather
// than retaining each minute forever. A process restart forgets this state.
class SingleRunnerLeaseStore implements SchedulerLeaseStore {
	private readonly tasks = new Map<
		string,
		{ active?: SchedulerLease; expires: number; completed?: number; failed?: number }
	>();
	async acquire(
		lease: SchedulerLease,
		leaseMs: number,
		options: SchedulerAcquireOptions = {},
	): Promise<boolean> {
		const task = this.tasks.get(lease.taskId) ?? { expires: 0 };

		if (task.active && task.expires > performance.now()) {
			return false;
		}

		const occurrence = Number(lease.occurrenceId);

		if (
			(task.completed ?? -Infinity) >= occurrence &&
			!(options.retryFailed === true && task.failed === occurrence)
		) {
			return false;
		}

		task.active = lease;
		task.expires = performance.now() + leaseMs;
		this.tasks.set(lease.taskId, task);

		return true;
	}
	async renew(lease: SchedulerLease, leaseMs: number): Promise<boolean> {
		const task = this.owned(lease);

		if (!task) {
			return false;
		}

		task.expires = performance.now() + leaseMs;

		return true;
	}
	async complete(lease: SchedulerLease): Promise<boolean> {
		return this.finish(lease, false);
	}
	async fail(lease: SchedulerLease): Promise<boolean> {
		return this.finish(lease, true);
	}
	async release(lease: SchedulerLease): Promise<void> {
		const task = this.tasks.get(lease.taskId);

		if (task?.active?.token === lease.token) {
			task.active = undefined;
		}
	}
	private owned(lease: SchedulerLease) {
		const task = this.tasks.get(lease.taskId);

		if (!task || task.active?.token !== lease.token || task.expires <= performance.now()) {
			return undefined;
		}

		return task;
	}
	/** A failed occurrence counts as attempted: it moves the mark but stays retryable. */
	private finish(lease: SchedulerLease, failed: boolean): boolean {
		const task = this.owned(lease);

		if (!task) {
			return false;
		}

		const occurrence = Number(lease.occurrenceId);

		task.completed = Math.max(task.completed ?? -Infinity, occurrence);
		task.failed = failed ? occurrence : task.failed === occurrence ? undefined : task.failed;
		task.active = undefined;

		return true;
	}
}

export type { SchedulerAcquireOptions, SchedulerLease, SchedulerLeaseStore };
export { RedisSchedulerLeaseStore, SingleRunnerLeaseStore };
