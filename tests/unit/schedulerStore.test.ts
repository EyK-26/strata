import { expect, mock, test } from 'bun:test';

import { runDueScheduledTasks, Schedule } from '@getstrata/core/scheduler/schedule';

import { RedisSchedulerLeaseStore, SingleRunnerLeaseStore } from '../../src/core/scheduler/leases';

test('local lease expiry rejects stale completion and release, and preserves a completed high-water mark', async () => {
	const store = new SingleRunnerLeaseStore();

	const old = { taskId: 'task', occurrenceId: '1000', token: 'old' };

	const replacement = { ...old, token: 'new' };

	expect(await store.acquire(old, 20)).toBe(true);
	expect(await store.acquire(replacement, 20)).toBe(false);
	await Bun.sleep(25);
	expect(await store.renew(old, 20)).toBe(false);
	expect(await store.complete(old)).toBe(false);
	expect(await store.acquire(replacement, 1000)).toBe(true);
	await store.release(old);
	expect(await store.renew(replacement, 1000)).toBe(true);
	expect(await store.complete(replacement)).toBe(true);
	expect(await store.acquire(old, 20)).toBe(false);
	expect(await store.acquire({ ...old, occurrenceId: '999' }, 20)).toBe(false);
	const later = { ...old, occurrenceId: '2000' };

	expect(await store.acquire(later, 1000)).toBe(true);
	await store.release(later);
	expect(await store.acquire(later, 1000)).toBe(true);
	await store.release({ ...old, taskId: 'missing' });
	expect(await store.renew({ ...old, taskId: 'missing' }, 20)).toBe(false);
	expect(await store.complete({ ...old, taskId: 'missing' })).toBe(false);
});

test('borrowed Redis clients retain ownership, malformed responses and hung commands fail visibly', async () => {
	const close = mock(() => {});

	const brokenCommand = new Error('Redis command failed');

	const client = {
		send: mock(async (): Promise<number> => {
			throw brokenCommand;
		}),
		close,
	};

	const failed = new RedisSchedulerLeaseStore({
		redisUrl: 'redis://unused',
		namespace: 'test',
		client,
	});

	const malformed = new RedisSchedulerLeaseStore({
		redisUrl: 'redis://unused',
		namespace: 'test',
		client: { send: async () => 'malformed' },
	});

	expect(
		() => new RedisSchedulerLeaseStore({ redisUrl: 'redis://unused', namespace: ' ' }),
	).toThrow('namespace');
	const lease = { taskId: 'task', occurrenceId: 'one', token: 'owner' };

	await expect(failed.acquire(lease, 100)).rejects.toBe(brokenCommand);
	expect(client.send).toHaveBeenCalledTimes(1);
	expect(close).not.toHaveBeenCalled();
	client.send.mockResolvedValueOnce(1);
	await expect(failed.acquire(lease, 100)).resolves.toBe(true);
	failed.close();
	expect(close).not.toHaveBeenCalled();

	await expect(malformed.acquire(lease, 100)).rejects.toThrow('Invalid scheduler store response');
	await expect(malformed.acquire(lease, 0)).rejects.toThrow('TTL');
	malformed.close();
	await expect(malformed.acquire(lease, 100)).rejects.toThrow('closed');
	const hung = new RedisSchedulerLeaseStore({
		redisUrl: 'redis://unused',
		namespace: 'test',
		commandTimeoutMs: 10,
		client: { send: () => new Promise(() => {}) },
	});

	await expect(hung.acquire(lease, 100)).rejects.toThrow('deadline');
	hung.close();
	expect(
		() =>
			new RedisSchedulerLeaseStore({
				redisUrl: 'redis://unused',
				namespace: 'test',
				commandTimeoutMs: 0,
			}),
	).toThrow('timeout');
});

test('bounded catch-up reuses the missed occurrence and respects completed leases', async () => {
	const seen: number[] = [];

	const now = new Date('2026-03-01T10:01:00Z');

	const schedule = new Schedule().command(
		'0 * * * *',
		'hourly',
		({ scheduledAt }) => {
			seen.push(scheduledAt.getTime());
		},
		{ catchUpMinutes: 2 },
	);

	const options = {
		coordination: 'redis',
		namespace: 'probe',
		leaseStore: new SingleRunnerLeaseStore(),
	} as const;

	await expect(
		runDueScheduledTasks(schedule, now, { ...options, coordination: 'single-runner' }),
	).rejects.toThrow('Redis');
	await expect(
		runDueScheduledTasks(schedule, now, { ...options, completedRetentionMs: 60000 }),
	).rejects.toThrow('retention');
	expect(() => schedule.command('* * * * *', 'huge', () => {}, { catchUpMinutes: 61 })).toThrow(
		'catchUpMinutes',
	);
	expect(await runDueScheduledTasks(schedule, now, { ...options, retryFailed: true })).toBe(0);
	expect(await runDueScheduledTasks(schedule, now, options)).toBe(1);
	expect(await runDueScheduledTasks(schedule, now, options)).toBe(0);
	expect(seen).toEqual([now.getTime() - 60000]);
});
