import { describe, expect, test } from 'bun:test';

import type {
	QuarantinedQueueMessage,
	QueueQuarantine,
} from '@getstrata/core/queue/queueQuarantine';

import type {
	QueueCommandApplication,
	QueueFailedBoot,
} from '../../../packages/strata-cli/src/queueFailed';
import {
	createQueueQuarantineCommands,
	openEnvironmentQuarantine,
} from '../../../packages/strata-cli/src/queueQuarantine';
import * as repositoryCommands from '../../../src/cli/commands/queueQuarantine';
import { commands } from '../../../src/cli/register';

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

	return {
		calls,
		closed: () => closed,
		commands: createQueueQuarantineCommands(() => {
			if (boot) {
				calls.push('open');
			}

			return quarantine;
		}, boot),
	};
}

function fakeApplication(calls: string[], stopped = true): QueueFailedBoot {
	return () => {
		calls.push('boot');

		return {
			application: {
				stop: async () => {
					calls.push('stop');

					return { successful: stopped };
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

		expect(await output(() => fake.commands.queueQuarantinedCommand())).toEqual([
			'No quarantined messages.',
		]);
		expect(fake.calls).toEqual(['list:undefined']);
		expect(fake.closed()).toBe(1);
	});

	test('lists each message with its reason, time and a preview', async () => {
		const long = 'x'.repeat(100);

		const fake = fakeQuarantine([
			message({}),
			message({ id: 'low:def', priority: 'low', reason: null, quarantinedAt: null, payload: long }),
		]);

		expect(await output(() => fake.commands.queueQuarantinedCommand('5'))).toEqual([
			'default:abc QUEUE_ENVELOPE_INVALID at 2026-12-01T12:00:00.000Z: "{not json"',
			`low:def reason unknown at time unknown: "${'x'.repeat(80)}" (100 chars)`,
		]);
		expect(fake.calls).toEqual(['list:5']);
	});
});

describe('queue:forget-quarantined', () => {
	test('requires an id before connecting', async () => {
		const fake = fakeQuarantine();

		await expect(fake.commands.queueForgetQuarantinedCommand()).rejects.toThrow(
			'queue:forget-quarantined requires a quarantined message id.',
		);
		expect(fake.closed()).toBe(0);
	});

	test('deletes one message, and fails for one that is not there', async () => {
		const fake = fakeQuarantine();

		expect(
			await output(() => fake.commands.queueForgetQuarantinedCommand('default:known')),
		).toEqual(['Deleted quarantined message default:known.']);
		await expect(fake.commands.queueForgetQuarantinedCommand('default:gone')).rejects.toThrow(
			'Quarantined message default:gone not found.',
		);
		expect(fake.calls).toEqual(['forget:default:known', 'forget:default:gone']);
		expect(fake.closed()).toBe(2);
	});
});

describe('queue:flush-quarantined', () => {
	test('requires explicit force before opening quarantine or deleting messages', async () => {
		const fake = fakeQuarantine([message({})]);

		for (const args of [[], ['--help'], ['--force', '--help']]) {
			await expect(fake.commands.queueFlushQuarantinedCommand(...args)).rejects.toThrow('--force');
		}

		expect(fake.calls).toEqual([]);
		expect(fake.closed()).toBe(0);
	});

	test('reports how many messages it deleted', async () => {
		const fake = fakeQuarantine([message({}), message({ id: 'default:other' })]);

		expect(await output(() => fake.commands.queueFlushQuarantinedCommand('--force'))).toEqual([
			'Deleted 2 quarantined message(s).',
		]);
		expect(fake.closed()).toBe(1);
	});
});

describe('queue:recover-quarantined', () => {
	test('requires explicit force before booting the application or opening quarantine', async () => {
		const calls: string[] = [];

		const fake = fakeQuarantine([], fakeApplication(calls));

		for (const args of [[], ['--help'], ['--force', '--help'], ['--forced']]) {
			await expect(fake.commands.queueRecoverQuarantinedCommand(...args)).rejects.toThrow(
				'queue:recover-quarantined requires exactly one --force option to confirm deletion.',
			);
		}

		expect([...calls, ...fake.calls]).toEqual([]);
	});

	test('requires an application to record failed jobs', async () => {
		const fake = fakeQuarantine();

		await expect(fake.commands.queueRecoverQuarantinedCommand('--force')).rejects.toThrow(
			'queue:recover-quarantined requires the application to record failed jobs.',
		);
		expect(fake.calls).toEqual([]);
	});

	test('boots the application before opening quarantine, and reports kept messages', async () => {
		const calls: string[] = [];

		const fake = fakeQuarantine([], fakeApplication(calls));

		expect(await output(() => fake.commands.queueRecoverQuarantinedCommand('--force'))).toEqual([
			'Kept quarantined message low:1-0: QUEUE_HANDOFF_INVALID.',
			'Recorded 2 quarantined message(s) as failed jobs.',
		]);
		expect(calls).toEqual(['boot', 'stop']);
		expect(fake.calls).toEqual(['open', 'recover:function']);
		expect(fake.closed()).toBe(1);
	});

	test('an unclean application stop fails the command after recovery', async () => {
		const calls: string[] = [];

		const fake = fakeQuarantine([], fakeApplication(calls, false));

		await expect(
			output(() => fake.commands.queueRecoverQuarantinedCommand('--force')),
		).rejects.toThrow('Queue application shutdown did not complete cleanly.');
		expect(fake.closed()).toBe(1);
	});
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

	test('the repository CLI registers the commands from one module', async () => {
		expect(await commands['queue:quarantined']?.()).toBe(
			repositoryCommands.queueQuarantinedCommand,
		);
		expect(await commands['queue:forget-quarantined']?.()).toBe(
			repositoryCommands.queueForgetQuarantinedCommand,
		);
		expect(await commands['queue:flush-quarantined']?.()).toBe(
			repositoryCommands.queueFlushQuarantinedCommand,
		);
		expect(await commands['queue:recover-quarantined']?.()).toBe(
			repositoryCommands.queueRecoverQuarantinedCommand,
		);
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

test('quarantine commands capture their owning environment before invocation', async () => {
	const environment = { REDIS_URL: 'redis://localhost:6379', QUEUE_DRIVER: 'wrong-owner' };

	const commands = createQueueQuarantineCommands(environment);

	environment.QUEUE_DRIVER = 'sync';
	await expect(commands.queueQuarantinedCommand()).rejects.toThrow('QUEUE_DRIVER="wrong-owner"');
	const other = createQueueQuarantineCommands({ REDIS_URL: 'invalid' });

	await expect(other.queueFlushQuarantinedCommand('--force')).rejects.toThrow(
		'valid redis:// or rediss://',
	);
});
