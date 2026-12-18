import { expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';

import {
	createSchedulerLeaseStore,
	RedisSchedulerLeaseStore,
	runDueScheduledTasks,
	Schedule,
	SchedulerRunError,
} from '@getstrata/core/scheduler/schedule';
import { RedisClient } from 'bun';

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';

function scope() {
	return `test:scheduler:${crypto.randomUUID()}`;
}

const timing = {
	coordination: 'redis' as const,
	redisUrl,
	leaseMs: 300,
	renewalMs: 70,
	commandTimeoutMs: 75,
	completedRetentionMs: 2000,
};

/** One run with its own Redis lease store, closed afterwards, as the CLI runs it. */
async function runWithRedis(
	schedule: Schedule,
	now: Date,
	options: { namespace: string; retryFailed?: boolean },
): Promise<number> {
	const leaseStore = createSchedulerLeaseStore({ ...timing, ...options });

	try {
		return await runDueScheduledTasks(schedule, now, { ...timing, ...options, leaseStore });
	} finally {
		leaseStore?.close();
	}
}

function worker(namespace: string, now: Date, mode = 'once') {
	return Bun.spawn(
		[process.execPath, 'tests/fixtures/schedulerWorker.ts', namespace, now.toISOString(), mode],
		{ env: { ...process.env, REDIS_URL: redisUrl }, stdout: 'pipe', stderr: 'pipe' },
	);
}

async function result(child: ReturnType<typeof worker>) {
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);

	if (code !== 0) {
		throw new Error(`Scheduler child failed (${code}): ${stderr}`);
	}

	return JSON.parse(stdout) as { completed: number };
}

test('three real scheduler processes renew a slow occurrence and only one applies its effect', async () => {
	const namespace = scope();

	const now = new Date();

	const client = new RedisClient(redisUrl);

	const children = Array.from({ length: 3 }, () => worker(namespace, now));

	try {
		const results = await Promise.all(children.map(result));

		expect(results.reduce((total, item) => total + item.completed, 0)).toBe(1);
		expect(Number(await client.get(`${namespace}:effects`))).toBe(1);
		expect((await result(worker(namespace, now))).completed).toBe(0);
	} finally {
		for (const child of children) {
			child.kill();
		}

		await client.del(`${namespace}:effects`);
		client.close();
	}
}, 10_000);

test('killed owner expires and another process replays the same occurrence', async () => {
	const namespace = scope();

	const now = new Date();

	const client = new RedisClient(redisUrl);

	const child = worker(namespace, now, 'hold');

	try {
		const deadline = Date.now() + 4000;

		while (!(await client.get(`${namespace}:effects`))) {
			if (Date.now() > deadline) {
				throw new Error('Scheduler owner did not start.');
			}

			await Bun.sleep(10);
		}

		const digest = createHash('sha256')
			.update(JSON.stringify([namespace, 'effect']))
			.digest('hex');

		const active = `scheduler:{${digest}}:active`;

		expect(await client.get(active)).toBeTruthy();
		child.kill('SIGKILL');
		await child.exited;

		while (await client.get(active)) {
			if (Date.now() > deadline) {
				throw new Error('Killed scheduler owner did not expire.');
			}

			await Bun.sleep(10);
		}

		// Slow periodic renewal is covered separately. Exercise takeover and completion here.
		expect((await result(worker(namespace, now, 'replay'))).completed).toBe(1);
		expect((await result(worker(namespace, now, 'replay'))).completed).toBe(0);
		// A side effect performed before death can repeat: this is deliberately not exactly once.
		expect(Number(await client.get(`${namespace}:effects`))).toBe(2);
	} finally {
		child.kill();
		await client.del(`${namespace}:effects`);
		client.close();
	}
}, 10_000);

test("stale ownership cannot renew, complete or release another runner's occurrence", async () => {
	const store = new RedisSchedulerLeaseStore({
		redisUrl,
		namespace: scope(),
		commandTimeoutMs: 75,
	});

	const old = { taskId: 'task', occurrenceId: 'one', token: crypto.randomUUID() };

	const next = { ...old, token: crypto.randomUUID() };

	try {
		expect(await store.acquire(old, 100)).toBe(true);
		await Bun.sleep(120);
		expect(await store.acquire(next, 1000)).toBe(true);
		expect(await store.renew(old, 1000)).toBe(false);
		expect(await store.complete(old, 1000)).toBe(false);
		await store.release(old);
		expect(await store.renew(next, 1000)).toBe(true);
		expect(await store.complete(next, 1000)).toBe(true);
		expect(await store.acquire(old, 100)).toBe(false);
	} finally {
		store.close();
	}
});

test("different minute occurrences cannot overlap while a task's lease is renewed", async () => {
	const namespace = scope();

	let entered: () => void = () => {};

	let release: () => void = () => {};

	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});

	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});

	const now = new Date();

	const first = new Schedule().command('* * * * *', 'task', async ({ assertOwnership }) => {
		entered();
		await gate;
		await assertOwnership();
	});

	let overlap = false;

	const second = new Schedule().command('* * * * *', 'task', () => {
		overlap = true;
	});

	const running = runWithRedis(first, now, { namespace });

	try {
		await started;
		await Bun.sleep(650);
		expect(await runWithRedis(second, new Date(now.getTime() + 60_000), { namespace })).toBe(0);
		expect(overlap).toBe(false);
		release();
		expect(await running).toBe(1);
		expect(await runWithRedis(second, new Date(now.getTime() + 60_000), { namespace })).toBe(1);
	} finally {
		release();
		await running.catch(() => {});
	}
});

test('namespace isolation and task failure allow deliberate retry without premature completion', async () => {
	const namespace = scope();

	const now = new Date();

	let attempts = 0;

	const ids: string[] = [];

	const task = new Schedule().command('* * * * *', 'task', ({ occurrenceId }) => {
		ids.push(occurrenceId);

		if (++attempts === 1) {
			throw new Error('business failed');
		}
	});

	const failure = await runWithRedis(task, now, { namespace }).catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(AggregateError);
	expect((failure as AggregateError).errors).toHaveLength(1);
	expect((failure as AggregateError).errors[0]?.message).toBe('business failed');
	// The failed occurrence was attempted; only a deliberate retry runs it again.
	expect(await runWithRedis(task, now, { namespace })).toBe(0);
	expect(attempts).toBe(1);
	expect(await runWithRedis(task, now, { namespace, retryFailed: true })).toBe(1);
	expect(await runWithRedis(task, now, { namespace })).toBe(0);
	expect(await runWithRedis(task, now, { namespace, retryFailed: true })).toBe(0);
	expect(await runWithRedis(task, now, { namespace: `${namespace}:other` })).toBe(1);
	expect(ids[0]).toBe(ids[1]);
	expect(ids[2]).not.toBe(ids[0]);
});

test('a peer runner that reaches a task after it failed elsewhere does not run it again', async () => {
	const namespace = scope();

	const now = new Date();

	const slowStarted = Promise.withResolvers<void>();

	const gate = Promise.withResolvers<void>();

	const runs: string[] = [];

	// Replicas share their definitions: a slow task, then one that fails.
	const replica = (name: string) =>
		new Schedule()
			.command('* * * * *', 'slow', async () => {
				runs.push(`${name}:slow`);
				slowStarted.resolve();
				await gate.promise;
			})
			.command('* * * * *', 'throws', () => {
				runs.push(`${name}:throws`);

				throw new Error('business failed');
			});

	const late = runWithRedis(replica('late'), now, { namespace });

	await slowStarted.promise;

	const early = await runWithRedis(replica('early'), now, { namespace }).catch(
		(error: unknown) => error,
	);

	gate.resolve();

	expect(await late).toBe(1);
	expect(runs).toEqual(['late:slow', 'early:throws']);
	expect(early).toBeInstanceOf(SchedulerRunError);
	expect((early as SchedulerRunError).failedTasks).toEqual(['throws']);
	expect((early as SchedulerRunError).message).toBe('Scheduled tasks failed: throws.');
});

test('completion metadata expires and closing a borrowed store leaves its Redis client usable', async () => {
	const client = new RedisClient(redisUrl);

	const store = new RedisSchedulerLeaseStore({ redisUrl, namespace: scope(), client });

	const lease = { taskId: 'task', occurrenceId: 'one', token: crypto.randomUUID() };

	try {
		expect(await store.acquire(lease, 1000)).toBe(true);
		expect(await store.complete(lease, 100)).toBe(true);
		expect(await store.acquire(lease, 1000)).toBe(false);
		await Bun.sleep(120);
		expect(await store.acquire(lease, 1000)).toBe(true);
		await store.release(lease);
		store.close();
		expect(await client.send('PING', [])).toBe('PONG');
	} finally {
		client.close();
	}
});

test('rolling definitions retain the same occurrence identity', async () => {
	const namespace = scope();

	const now = new Date();

	let effects = 0;

	const previous = new Schedule().command('* * * * *', 'stable-task', () => {
		effects++;
	});

	const next = new Schedule().command('*/1 * * * *', 'stable-task', () => {
		effects++;
	});

	expect(await runWithRedis(previous, now, { namespace })).toBe(1);
	expect(await runWithRedis(next, now, { namespace })).toBe(0);
	expect(effects).toBe(1);
});

test('wrong Redis key types fail before any lease mutation', async () => {
	const namespace = scope();

	const lease = { taskId: 'task', occurrenceId: 'one', token: crypto.randomUUID() };

	const digest = createHash('sha256')
		.update(JSON.stringify([namespace, lease.taskId]))
		.digest('hex');

	const occurrence = createHash('sha256').update(lease.occurrenceId).digest('hex');

	const active = `scheduler:{${digest}}:active`;

	const malformed = `scheduler:{${digest}}:completed:${occurrence}`;

	const client = new RedisClient(redisUrl);

	const store = new RedisSchedulerLeaseStore({ redisUrl, namespace });

	try {
		await client.send('LPUSH', [malformed, 'bad-type']);
		await expect(store.acquire(lease, 1000)).rejects.toThrow('Unexpected scheduler key type');
		expect(await client.get(active)).toBeNull();
	} finally {
		await client.del(malformed);
		store.close();
		client.close();
	}
});

test('an unacknowledged Redis claim is never retried and later tasks reconnect within the same minute', async () => {
	const namespace = scope();

	const now = new Date();

	const ran: string[] = [];

	const schedule = new Schedule();

	for (const name of ['uncertain', 'second', 'third']) {
		schedule.command('* * * * *', name, () => {
			ran.push(name);
		});
	}

	const send = RedisClient.prototype.send;

	const claims: RedisClient[] = [];

	let firstResult: unknown;

	const intercept = spyOn(RedisClient.prototype, 'send').mockImplementation(async function (
		this: RedisClient,
		command,
		args,
	) {
		if (command === 'EVAL' && args[5] === 'acquire') {
			claims.push(this);

			if (claims.length === 1) {
				// Redis accepted the mutation. Withhold only this reply, leaving other clients untouched.
				firstResult = await send.call(this, command, args);

				return new Promise<never>(() => {});
			}
		}

		return send.call(this, command, args);
	});

	const settings = {
		coordination: 'redis',
		redisUrl,
		namespace,
		leaseMs: 3000,
		commandTimeoutMs: 250,
	} as const;

	const leaseStore = createSchedulerLeaseStore(settings);

	try {
		const failure = await runDueScheduledTasks(schedule, now, {
			...settings,
			leaseStore,
			completedRetentionMs: 3000,
		}).catch((error: unknown) => error);

		expect(firstResult).toBe(1);
		expect(failure).toBeInstanceOf(AggregateError);
		expect(failure).toMatchObject({ failedTasks: ['uncertain'] });
		expect((failure as AggregateError).errors).toHaveLength(1);
		expect((failure as AggregateError).errors[0]?.message).toBe(
			'Scheduler store deadline exceeded.',
		);
		expect(claims).toHaveLength(3);
		expect(claims[1]).not.toBe(claims[0]);
		expect(claims[2]).toBe(claims[1]);
		expect(ran).toEqual(['second', 'third']);
	} finally {
		intercept.mockRestore();
	}
});
