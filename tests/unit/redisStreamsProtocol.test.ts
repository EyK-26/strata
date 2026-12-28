import { describe, expect, spyOn, test } from 'bun:test';

import { RedisClient } from 'bun';

import { Job } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';

import { RedisStreamsQueue } from '../../src/core/queue/redisStreams';
import {
	ensureStreamGroup,
	parseStreamEntry,
	pollStreamPriorities,
	scheduleStreamRetry,
} from '../../src/core/queue/redisStreamsProtocol';
import { RedisStreamsWorker } from '../../src/core/queue/redisStreamsWorker';

test('streams dispatch requires a registered job before contacting Redis', async () => {
	class UnknownJob extends Job {
		async handle() {
			throw new Error('Unregistered job must not run');
		}
	}

	const queue = new RedisStreamsQueue('redis://127.0.0.1:1', new JobRegistry());

	try {
		await expect(queue.dispatch(new UnknownJob(), {})).rejects.toThrow('Job is not registered');
	} finally {
		queue.close();
	}
});

test('stopping a Streams worker during group initialization prevents the first poll', async () => {
	const initializing = Promise.withResolvers<void>();

	const release = Promise.withResolvers<string>();

	const send = spyOn(RedisClient.prototype, 'send').mockImplementation(async (command) => {
		expect(command).toBe('EVALSHA');
		initializing.resolve();

		return release.promise;
	});

	const unexpected = () => {
		throw new Error('Stopping worker must not admit a job');
	};

	const worker = new RedisStreamsWorker(
		'redis://127.0.0.1:1',
		{ recordFailure: unexpected, runAttempt: unexpected },
		new JobRegistry(),
		1,
		['fixture'],
	);

	try {
		const running = worker.processNext();

		await initializing.promise;
		worker.requestStop();
		release.resolve('OK');
		expect(await running).toBe(false);
		expect(send.mock.calls.map(([command]) => command)).toEqual(['EVALSHA']);
	} finally {
		release.resolve('OK');
		worker.close();
		send.mockRestore();
	}
});

function replies(values: unknown[]) {
	return {
		send: async () => {
			if (!values.length) {
				throw new Error('Unexpected protocol call');
			}

			return values.shift();
		},
	};
}

test('a hit on an empty priority key is rejected before job admission', async () => {
	const protocol = replies(['OK', ['1', '1', '1-0', 'payload', 1, '0-0']]);

	const send = spyOn(RedisClient.prototype, 'send').mockImplementation(protocol.send);

	const unexpected = () => {
		throw new Error('An empty queue key must not admit a job');
	};

	const worker = new RedisStreamsWorker(
		'redis://127.0.0.1:1',
		{ recordFailure: unexpected, runAttempt: unexpected },
		new JobRegistry(),
		0,
		[''],
	);

	try {
		await expect(worker.processNext()).rejects.toThrow('Invalid Redis stream poll response');
		expect(send.mock.calls.map(([command]) => command)).toEqual(['EVALSHA', 'EVALSHA']);
	} finally {
		worker.close();
		send.mockRestore();
	}
});

describe('Streams protocol boundaries', () => {
	test('rejects retry delays that cannot be represented safely before accessing Redis', async () => {
		for (const delay of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
			await expect(
				scheduleStreamRetry(
					replies([]) as never,
					'key',
					{ id: '1-0', owner: 'owner', payload: '{}' },
					{ name: 'job', jobId: 'job-1', attempts: 0, payload: {} },
					delay,
				),
			).rejects.toThrow('Invalid Streams retry delay');
		}
	});
	test('rejects invalid entry framing and reads only string fields', () => {
		for (const value of [null, [], [1, []], ['1-0', null]]) {
			expect(() => parseStreamEntry(value)).toThrow('Invalid Redis stream entry');
		}

		expect(parseStreamEntry(['1-0', ['other', 'field']]).field('payload')).toBeUndefined();
		expect(parseStreamEntry(['1-0', ['payload', 3]]).field('payload')).toBeUndefined();
	});
	test('only BUSYGROUP is accepted during concurrent group initialization', async () => {
		const busy = {
			send: async () => {
				throw new Error('BUSYGROUP group exists');
			},
		};

		await expect(ensureStreamGroup(busy as never, 'key')).resolves.toBeUndefined();
		const fail = {
			send: async () => {
				throw new Error('Connection unavailable');
			},
		};

		await expect(ensureStreamGroup(fail as never, 'key')).rejects.toThrow('Connection unavailable');
		const createFail = {
			send: async () => {
				throw new Error('WRONGTYPE stream');
			},
		};

		await expect(ensureStreamGroup(createFail as never, 'key')).rejects.toThrow('WRONGTYPE');
	});
});

describe('pollStreamPriorities', () => {
	test('reads an empty priority set and a hit from one reply', async () => {
		const idle = replies([['0', '4-0', '0-0']]);

		await expect(
			pollStreamPriorities(idle as never, ['high', 'low'], 'owner', ['0-0', '0-0']),
		).resolves.toEqual({
			cursors: ['4-0', '0-0'],
			hit: null,
		});

		const hit = replies([['1', '1', '9-1', '{"id":1}', 2, '8-0', '0-0']]);

		await expect(
			pollStreamPriorities(hit as never, ['high', 'low'], 'owner', ['0-0', '0-0']),
		).resolves.toEqual({
			cursors: ['8-0', '0-0'],
			hit: {
				index: 0,
				reservation: { id: '9-1', owner: 'owner', payload: '{"id":1}', deliveries: 2 },
			},
		});
	});

	test('rejects a reply that does not match the priority count', async () => {
		await expect(
			pollStreamPriorities(replies([null]) as never, ['high'], 'owner', ['0-0']),
		).rejects.toThrow('stream poll response');
		await expect(
			pollStreamPriorities(replies([['0']]) as never, ['high'], 'owner', ['0-0']),
		).rejects.toThrow('stream poll response');
		await expect(
			pollStreamPriorities(
				replies([['1', '2', '9-1', 'body', 1, '0-0']]) as never,
				['high'],
				'owner',
				['0-0'],
			),
		).rejects.toThrow('stream poll response');
	});

	test('rejects invalid delivery counts', async () => {
		for (const count of [0, -1, 1.5, 'invalid']) {
			await expect(
				pollStreamPriorities(
					replies([['1', '1', '9-1', 'body', count, '0-0']]) as never,
					['high'],
					'owner',
					['0-0'],
				),
			).rejects.toThrow('Invalid Redis stream delivery count');
		}
	});
});

test('unknown hit flags and truncated claimed entries cannot be delivered', async () => {
	for (const response of [
		['unknown', '1', '9-1', 'body', '0-0'],
		['1', '1', '9-1', 'body'],
	]) {
		await expect(
			pollStreamPriorities(replies([response]) as never, ['only'], 'owner', ['0-0']),
		).rejects.toThrow('stream poll response');
	}
});
