import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';

import type { QueueCommandApplication, QueueFailedBoot } from '#cli/queueFailed';
import { openEnvironmentQuarantine } from '#cli/queueQuarantine';
import * as queueQuarantine from '#core/queue/queueQuarantine';
import type { QuarantinedQueueMessage, QueueQuarantine } from '#core/queue/queueQuarantine';

import { commandsOver } from '../../helpers/operatorCommands';

import { captureConsole } from './helpers';

function fakeQuarantine(messages: QuarantinedQueueMessage[] = [], boot?: QueueFailedBoot) {
	const calls: string[] = [];

	let closed = 0;

	const quarantine: QueueQuarantine = {
		async list(limit) {
			calls.push(`list:${limit}`);

			return messages;
		},
		async forget(id) {
			calls.push(`forget:${id}`);

			return id === 'default:known';
		},
		async flush() {
			calls.push('flush');

			return messages.length;
		},
		async recoverStorageUnavailable(services) {
			calls.push(`recover:${typeof services.recordFailure}`);

			return { recovered: 2, retained: [{ id: 'low:1-0', reason: 'QUEUE_HANDOFF_INVALID' }] };
		},
		async holding(deliveryKey) {
			calls.push(`holding:${deliveryKey}`);

			return null;
		},
		close() {
			closed++;
		},
	};

	spyOn(queueQuarantine, 'createRedisQueueQuarantine').mockImplementation(() => {
		if (boot) {
			calls.push('open');
		}

		return quarantine;
	});

	return {
		calls,
		quarantine,
		closed: () => closed,
		run: commandsOver(boot ?? fakeApplication(calls), {
			REDIS_URL: 'redis://localhost:6379',
		}),
	};
}

afterEach(() => {
	mock.restore();
});

function fakeApplication(calls: string[], stopped = true): QueueFailedBoot {
	return () => {
		calls.push('boot');

		return {
			application: {
				stop: async () => {
					calls.push('stop');

					return { successful: stopped, snapshot: { errors: [] } };
				},
			},
			queueServices: { recordFailure: async () => undefined },
		} as unknown as QueueCommandApplication;
	};
}

async function output(run: () => unknown): Promise<string[]> {
	const console = captureConsole();

	try {
		await run();
	} finally {
		console.restore();
	}

	return console.logs;
}

const message = (overrides: Partial<QuarantinedQueueMessage>): QuarantinedQueueMessage => ({
	id: 'default:abc',
	priority: 'default',
	reason: 'QUEUE_ENVELOPE_INVALID',
	quarantinedAt: new Date(Date.UTC(2026, 11, 1, 12)),
	payload: '{not json',
	...overrides,
});

describe('queue:quarantined', () => {
	test('says when nothing is quarantined and closes the connection', async () => {
		const fake = fakeQuarantine();

		expect(await output(() => fake.run('queue:quarantined'))).toEqual(['No quarantined messages.']);
		expect(fake.calls).toEqual(['list:undefined']);
		expect(fake.closed()).toBe(1);
	});

	test('lists each message with its reason, time and a preview', async () => {
		const long = 'x'.repeat(100);

		const fake = fakeQuarantine([
			message({}),
			message({ id: 'low:def', priority: 'low', reason: null, quarantinedAt: null, payload: long }),
		]);

		const [table] = await output(() => fake.run('queue:quarantined', '5'));

		expect(table?.split('\n')).toEqual([
			expect.stringMatching(/id\s+reason\s+quarantined at\s+characters\s+preview/),
			expect.stringMatching(
				/default:abc\s+QUEUE_ENVELOPE_INVALID\s+2026-12-01T12:00:00\.000Z\s+9\s+"\{not json"$/,
			),
			expect.stringMatching(/low:def\s+reason unknown\s+time unknown\s+100\s+"x{80}"$/),
		]);

		const [json] = await output(() => fake.run('queue:quarantined', '5', '--json'));

		expect(JSON.parse(json ?? '')).toMatchObject([
			{ id: 'default:abc', preview: '{not json', length: 9 },
			{ id: 'low:def', preview: 'x'.repeat(80), length: 100 },
		]);
		expect(fake.calls).toEqual(['list:5', 'list:5']);
	});
});

describe('queue:forget-quarantined', () => {
	test('requires an id before connecting', async () => {
		const fake = fakeQuarantine();

		await expect(fake.run('queue:forget-quarantined')).rejects.toThrow(
			'queue:forget-quarantined requires <id>.',
		);
		expect(fake.closed()).toBe(0);
	});

	test('deletes one message, and fails for one that is not there', async () => {
		const fake = fakeQuarantine();

		expect(await output(() => fake.run('queue:forget-quarantined', 'default:known'))).toEqual([
			'Deleted quarantined message default:known.',
		]);
		await expect(fake.run('queue:forget-quarantined', 'default:gone')).rejects.toThrow(
			'Quarantined message default:gone not found.',
		);
		expect(fake.calls).toEqual(['forget:default:known', 'forget:default:gone']);
		expect(fake.closed()).toBe(2);
	});
});

describe('queue:flush-quarantined', () => {
	test('requires explicit force before opening quarantine or deleting messages', async () => {
		const fake = fakeQuarantine([message({})]);

		for (const args of [[], ['--force=yes']]) {
			await expect(fake.run('queue:flush-quarantined', ...args)).rejects.toThrow('--force');
		}

		expect(fake.calls).toEqual([]);
		expect(fake.closed()).toBe(0);
	});

	test('reports how many messages it deleted', async () => {
		const fake = fakeQuarantine([message({}), message({ id: 'default:other' })]);

		expect(await output(() => fake.run('queue:flush-quarantined', '--force'))).toEqual([
			'Deleted 2 quarantined message(s).',
		]);
		expect(fake.closed()).toBe(1);
	});
});

describe('queue:recover-quarantined', () => {
	test('requires explicit force before booting the application or opening quarantine', async () => {
		const calls: string[] = [];

		const fake = fakeQuarantine([], fakeApplication(calls));

		await expect(fake.run('queue:recover-quarantined')).rejects.toThrow('requires --force');
		await expect(fake.run('queue:recover-quarantined', '--forced')).rejects.toThrow(
			'Unknown option',
		);

		expect([...calls, ...fake.calls]).toEqual([]);
	});

	test('boots the application before opening quarantine, and reports kept messages', async () => {
		const calls: string[] = [];

		const fake = fakeQuarantine([], fakeApplication(calls));

		expect(await output(() => fake.run('queue:recover-quarantined', '--force'))).toEqual([
			'Kept quarantined message low:1-0: QUEUE_HANDOFF_INVALID.',
			'Recorded 2 quarantined message(s) as failed jobs.',
		]);
		expect(calls).toEqual(['boot', 'stop']);
		expect(fake.calls).toEqual(['open', 'recover:function']);
		expect(fake.closed()).toBe(1);
	});

	test('a message whose record was refused is reported masked and fails the command', async () => {
		const fake = fakeQuarantine();

		fake.quarantine.recoverStorageUnavailable = async () => ({
			recovered: 1,
			retained: [
				{ id: 'low:1-0', reason: 'QUEUE_HANDOFF_INVALID' },
				{
					id: 'low:2-0',
					reason: 'its failed job was refused',
					error: new Error('no room at postgres://app:hunter2@db/shop\nprivate row'),
				},
			],
		});

		const console = captureConsole();

		try {
			await expect(fake.run('queue:recover-quarantined', '--force')).rejects.toThrow(
				'1 quarantined message(s) could not be recorded as failed jobs.',
			);
		} finally {
			console.restore();
		}

		expect(console.logs).toEqual([
			'Kept quarantined message low:1-0: QUEUE_HANDOFF_INVALID.',
			expect.stringMatching(
				/^Kept quarantined message low:2-0: its failed job was refused \(no room at [^\n]*\)\.$/,
			),
			'Recorded 1 quarantined message(s) as failed jobs.',
		]);
		expect(console.logs.join('')).not.toContain('hunter2');
		expect(console.logs.join('')).not.toContain('private row');
	});

	test('an unclean application stop fails the command after recovery', async () => {
		const calls: string[] = [];

		const fake = fakeQuarantine([], fakeApplication(calls, false));

		await expect(output(() => fake.run('queue:recover-quarantined', '--force'))).rejects.toThrow(
			'Application shutdown did not complete cleanly.',
		);
		expect(fake.closed()).toBe(1);
	});
});

test('queue:retry asks the quarantine of its environment before it replays a delivery', async () => {
	const calls: string[] = [];

	const failedJob = { id: 7, delivery_key: 'delivery-7' };

	const fake = fakeQuarantine(
		[],
		() =>
			({
				...fakeApplication(calls)(),
				queueServices: {
					retry: async (_id: number, replay: (job: typeof failedJob) => unknown) =>
						replay(failedJob),
				},
			}) as unknown as QueueCommandApplication,
	);

	spyOn(queueQuarantine, 'createRedisQueueQuarantine').mockImplementation(
		() =>
			({
				holding: async (deliveryKey: string) => `held as ${deliveryKey}`,
				close: () => {},
			}) as unknown as QueueQuarantine,
	);

	await expect(fake.run('queue:retry', '7')).rejects.toThrow(
		'Failed job #7 is still held in queue quarantine as held as delivery-7.',
	);
	expect(calls).toEqual(['boot', 'stop']);
});

describe('environment quarantine', () => {
	test('requires REDIS_URL', () => {
		expect(() => openEnvironmentQuarantine({})).toThrow(
			'Queue quarantine commands require REDIS_URL.',
		);
	});

	test('opens the Redis Streams quarantine without connecting until used', () => {
		const quarantine = openEnvironmentQuarantine({
			REDIS_URL: 'redis://localhost:6379',
		});

		quarantine.close();
	});
});

test('quarantine rejects invalid queue settings and URLs before opening Redis', () => {
	for (const environment of [
		{ QUEUE_DRIVER: 'unknown' },
		{ QUEUE_MAX_ATTEMPTS: '0' },
		{ QUEUE_BACKOFF_MS: '-1' },
		{ QUEUE_VISIBILITY_MS: '29' },
	]) {
		expect(() =>
			openEnvironmentQuarantine({
				REDIS_URL: 'redis://localhost:6379',
				...environment,
			}),
		).toThrow('Invalid environment');
	}

	for (const url of ['invalid', 'http://localhost', 'redis:///']) {
		expect(() => openEnvironmentQuarantine({ REDIS_URL: url })).toThrow(
			'require a valid redis:// or rediss:// REDIS_URL',
		);
	}
});
