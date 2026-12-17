import { afterEach, expect, test } from 'bun:test';

import { Job } from '@getstrata/core/queue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import { RedisStreamsQueue } from '@getstrata/core/queue/redisQueue';

class TimedJob extends Job {
	static override readonly jobName = 'queue.command-timeout';
	async handle() {}
}

const job = new TimedJob();

const registry = new JobRegistry();

registry.register(TimedJob.jobName, () => job);
registry.track(TimedJob.jobName, job);

const owned: { close(): void }[] = [];

afterEach(() => {
	for (const item of owned.splice(0)) {
		item.close();
	}
});

/** Accepts connections and never answers, so every call waits on the deadline, never on I/O. */
function silentServer() {
	let connections = 0;

	const server = Bun.listen({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			open() {
				connections++;
			},
			data() {},
		},
	});

	owned.push({ close: () => server.stop(true) });

	return { url: `redis://127.0.0.1:${server.port}`, connections: () => connections };
}

function queueFor(url: string, commandTimeoutMs?: number) {
	const queue = new RedisStreamsQueue(url, registry, undefined, undefined, commandTimeoutMs);

	owned.push(queue);

	return queue;
}

const DEADLINE = {
	code: 'ERR_QUEUE_REDIS_DEADLINE',
	message:
		'Queue Redis call did not finish within 50 ms (QUEUE_COMMAND_TIMEOUT_MS). The job may still have been enqueued.',
};

test('each producer operation fails at the command timeout when Redis does not answer', async () => {
	const server = silentServer();

	const queue = queueFor(server.url, 50);

	const operations: [string, () => Promise<unknown>][] = [
		['dispatch', () => queue.dispatch(job, {})],
		['enqueue', () => queue.enqueue(job, {})],
		['enqueue with a deadline', () => queue.enqueue(job, {}, { timeoutMs: 1000 })],
		['cancellable enqueue', () => queue.enqueue(job, {}, { cancellable: true })],
		['cancel', () => queue.cancel(`${'strata:queue:default'}:stream/${crypto.randomUUID()}`)],
	];

	for (const [name, operation] of operations) {
		const started = performance.now();

		await expect(operation(), name).rejects.toMatchObject(DEADLINE);
		// Bounded by the deadline, not by reconnection backoff (Bun's default is tens of seconds).
		expect(performance.now() - started, name).toBeLessThan(2000);
	}

	// A connection that missed its deadline is replaced, never reused for the next call.
	expect(server.connections()).toBe(operations.length);
});

test('the command timeout defaults to 5000 ms and is validated like QUEUE_COMMAND_TIMEOUT_MS', () => {
	for (const invalid of [0, -1, 1.5, 2_147_483_648, Number.NaN]) {
		expect(() => queueFor('redis://127.0.0.1:1', invalid)).toThrow('QUEUE_COMMAND_TIMEOUT_MS');
	}

	for (const valid of [1, 2_147_483_647, undefined]) {
		expect(() => queueFor('redis://127.0.0.1:1', valid)).not.toThrow();
	}
});

test('a refused connection fails fast instead of retrying until the deadline', async () => {
	const queue = queueFor('redis://127.0.0.1:1', 60_000);

	const started = performance.now();

	await expect(queue.dispatch(job, {})).rejects.toMatchObject({
		code: 'ERR_REDIS_CONNECTION_CLOSED',
	});
	expect(performance.now() - started).toBeLessThan(10_000);
});

test('a closed queue refuses further calls without connecting', async () => {
	const server = silentServer();

	const queue = queueFor(server.url, 50);

	queue.close();
	await expect(queue.dispatch(job, {})).rejects.toThrow('Redis Streams queue is closed.');
	expect(server.connections()).toBe(0);
});
