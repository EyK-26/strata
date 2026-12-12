import { describe, expect, test } from 'bun:test';

import {
	createQueueQuarantineCommands,
	openEnvironmentQuarantine,
} from '@getstrata/cli/queueQuarantine';
import type {
	QuarantinedQueueMessage,
	QueueQuarantine,
} from '@getstrata/core/queue/queueQuarantine';

import * as repositoryCommands from '../../../src/cli/commands/queueQuarantine';
import { commands } from '../../../src/cli/register';

import { captureConsole } from './helpers';

function fakeQuarantine(messages: QuarantinedQueueMessage[] = []) {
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
		close() {
			closed++;
		},
	};

	return {
		calls,
		closed: () => closed,
		commands: createQueueQuarantineCommands(() => quarantine),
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

	test('lists each message with its reason, time and a preview, older ones included', async () => {
		const long = 'x'.repeat(100);

		const fake = fakeQuarantine([
			message({}),
			message({ id: 'low:def', priority: 'low', reason: null, quarantinedAt: null, payload: long }),
		]);

		expect(await output(() => fake.commands.queueQuarantinedCommand('5'))).toEqual([
			'default:abc QUEUE_ENVELOPE_INVALID at 2026-12-01T12:00:00.000Z: "{not json"',
			`low:def reason unknown (quarantined before 7.0) at time unknown: "${'x'.repeat(80)}" (100 chars)`,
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
	test('reports how many messages it deleted', async () => {
		const fake = fakeQuarantine([message({}), message({ id: 'default:other' })]);

		expect(await output(() => fake.commands.queueFlushQuarantinedCommand())).toEqual([
			'Deleted 2 quarantined message(s).',
		]);
		expect(fake.closed()).toBe(1);
	});
});

describe('environment quarantine', () => {
	test('requires REDIS_URL and a valid transport', () => {
		expect(() => openEnvironmentQuarantine({})).toThrow(
			'Queue quarantine commands require REDIS_URL.',
		);
		expect(() =>
			openEnvironmentQuarantine({
				REDIS_URL: 'redis://localhost:6379',
				QUEUE_REDIS_TRANSPORT: 'kafka',
			}),
		).toThrow('QUEUE_REDIS_TRANSPORT="kafka": expected one of lists, streams');
	});

	test('opens the configured transport without connecting until used', () => {
		const quarantine = openEnvironmentQuarantine({
			REDIS_URL: 'redis://localhost:6379',
			QUEUE_REDIS_TRANSPORT: 'streams',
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
	});
});
