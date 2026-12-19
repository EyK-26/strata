import { describe, expect, test } from 'bun:test';

import { createRedisCommandChannel } from '../../src/core/runtime/redisCommandChannel';

const errors = {
	deadlineError: () => new Error('deadline'),
	closedError: () => new Error('closed'),
};

class SyntheticConnection {
	closed = 0;
	readonly pending: PromiseWithResolvers<unknown>[] = [];
	send() {
		const pending = Promise.withResolvers<unknown>();

		this.pending.push(pending);

		return pending.promise;
	}
	close() {
		this.closed++;
	}
}

describe('Redis command channel', () => {
	test('refuses a timeout a timer cannot hold', () => {
		for (const timeoutMs of [0, -1, 1.5, Number.NaN, 2_147_483_648]) {
			expect(() => createRedisCommandChannel({ redisUrl: 'unused', timeoutMs, ...errors })).toThrow(
				'Invalid Redis command timeout.',
			);
		}
	});

	test('reports each retired connection once, after the failure that retired it', async () => {
		const connections: SyntheticConnection[] = [];

		const retired: unknown[] = [];

		const channel = createRedisCommandChannel({
			redisUrl: 'unused',
			timeoutMs: 60_000,
			...errors,
			connect: () => {
				const connection = new SyntheticConnection();

				connections.push(connection);

				return connection;
			},
			onRetire: (reason) => retired.push(reason),
		});

		const first = new Error('first');

		const failures = Promise.allSettled([
			channel.run(() => Promise.reject(first)),
			channel.run(() => Promise.reject(new Error('second'))),
		]);

		expect((await failures).map((result) => result.status)).toEqual(['rejected', 'rejected']);
		expect(retired).toEqual([first]);
		expect(connections).toHaveLength(1);
		expect(connections[0]?.closed).toBe(1);
		channel.close();
		channel.close();
		expect(connections[0]?.closed).toBe(1);
	});

	test('closing while a retired connection still serves a command closes it once', async () => {
		const connections: SyntheticConnection[] = [];

		const channel = createRedisCommandChannel({
			redisUrl: 'unused',
			timeoutMs: 60_000,
			...errors,
			connect: () => {
				const connection = new SyntheticConnection();

				connections.push(connection);

				return connection;
			},
		});

		const pending = channel.run((connection) => connection.send('PING', []));

		await expect(channel.run(() => Promise.reject(new Error('failure')))).rejects.toThrow(
			'failure',
		);
		// Retired, but left open for the command still pending on it.
		expect(connections[0]?.closed).toBe(0);
		channel.close();
		expect(connections[0]?.closed).toBe(1);
		await expect(pending).rejects.toThrow('closed');
		expect(connections).toHaveLength(1);
		expect(connections[0]?.closed).toBe(1);
	});

	test('a borrowed client is never retired or closed, and closing still refuses its replies', async () => {
		const client = new SyntheticConnection();

		const retired: unknown[] = [];

		const channel = createRedisCommandChannel({
			redisUrl: 'unused',
			timeoutMs: 60_000,
			client,
			...errors,
			onRetire: (reason) => retired.push(reason),
		});

		await expect(
			channel.run(() => {
				throw new Error('synchronous failure');
			}),
		).rejects.toThrow('synchronous failure');
		const pending = channel.run((borrowed) => borrowed.send('PING', []));

		await Promise.resolve();
		expect(client.pending).toHaveLength(1);
		channel.close();
		client.pending[0]?.resolve('PONG');
		await expect(pending).rejects.toThrow('closed');
		expect(channel.closed).toBe(true);
		expect(retired).toEqual([]);
		expect(client.closed).toBe(0);
	});
});

test('replaces a previously healthy idle connection before admitting another command, without replay', async () => {
	let opens = 0,
		closes = 0,
		commands = 0,
		connected = true;

	const reasons: unknown[] = [];

	const channel = createRedisCommandChannel({
		redisUrl: 'unused',
		timeoutMs: 1000,
		...errors,
		onRetire: (error) => reasons.push(error),
		connect: () => {
			const id = ++opens;

			return {
				get connected() {
					return id !== 1 || connected;
				},
				close() {
					closes++;
				},
				async send() {
					commands++;

					return id;
				},
			};
		},
	});

	try {
		expect(await channel.run((client) => client.send('PING', []))).toBe(1);
		connected = false;
		expect(await channel.run((client) => client.send('PING', []))).toBe(2);
		expect(commands).toBe(2);
		expect(closes).toBe(1);
		expect(reasons).toHaveLength(1);
	} finally {
		channel.close();
	}
	expect(closes).toBe(2);
});
