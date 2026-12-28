import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { OutboxCommandOperations } from '#bootstrap/application';
import { applicationCommands } from '#cli/applicationCommands';
import { createOutboxFailedCommands } from '#cli/outboxFailed';
import {
	MAX_FAILED_OUTBOX_DELIVERIES,
	type UnregisteredOutboxDeliveries,
} from '#core/events/outbox/index';

import { createApplication } from '../../../src/core/runtime/application';

import { writeFakeApplication } from './fakeApplication';
import { captureConsole } from './helpers';

test('outbox pruning validates arguments before boot and forwards retention and limit to its owner', async () => {
	const application = createApplication({ providers: [] });

	const pruneCompleted = spyOn(
		{ pruneCompleted: async (_days?: number, _limit?: number) => 4 },
		'pruneCompleted',
	);

	const boot = spyOn(
		{
			boot: async () => ({
				application,
				outboxOperations: {
					getDelivery: async () => null,
					pruneCompleted,
					listFailed: async () => [],
					listUnregistered: async () => [],
					retry: async () => false,
					forget: async () => ({ forgotten: 0, running: 0, registered: 0 }),
				},
			}),
		},
		'boot',
	);

	const log = spyOn(console, 'log').mockImplementation(() => {});

	try {
		const { outboxPruneCommand: prune } = createOutboxFailedCommands(boot);

		await expect(prune('0')).rejects.toThrow('outbox:prune takes retention days and a limit');
		await expect(prune('7', '1e3')).rejects.toThrow(
			'outbox:prune takes retention days and a limit',
		);
		await expect(prune('7', '100', 'unexpected')).rejects.toThrow(
			'outbox:prune takes retention days and a limit',
		);
		expect(boot).not.toHaveBeenCalled();
		await application.start();
		await prune('14', '200');
		expect(pruneCompleted).toHaveBeenCalledWith(14, 200);
		expect(log).toHaveBeenCalledWith('Pruned 4 completed outbox event(s).');
	} finally {
		log.mockRestore();
	}
});

test('outbox commands use command boots and preserve shutdown failures', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-outbox-cli-'));

	const application = join(root, 'application.mjs');

	const log = spyOn(console, 'log').mockImplementation(() => {});

	try {
		await writeFile(
			application,
			`
let boots = 0;
let stops = 0;
export function boot({ migrate, mode }) {
	if (migrate !== false || mode !== 'command') throw new Error('unexpected boot options');
	if (stops !== boots) throw new Error('previous owner was not stopped exactly once');
	const attempt = ++boots;
	return {
		application: { stop: async () => ({ successful: ++stops < 4 }) },
		outboxOperations: attempt === 1 ? {
			listFailed: async limit => {
				if (limit !== 4) throw new Error('incorrect limit');
				return [];
			},
			listUnregistered: async () => []
		} : undefined
	};
}
`,
		);

		expect(applicationCommands({ root })).toEqual({});

		const commands = applicationCommands({
			root,
			application: await writeFakeApplication(root, 'application.mjs'),
		});

		const list = await commands['outbox:failed']?.();

		const retry = await commands['outbox:retry']?.();

		const forget = await commands['outbox:forget']?.();

		if (!list || !retry || !forget || !commands['outbox:prune']) {
			throw new Error('Missing outbox commands');
		}

		await list('4');

		expect(log).toHaveBeenCalledWith('No failed outbox deliveries.');
		await expect(retry('event-1', 'listener')).rejects.toThrow('operations binding');
		await expect(forget('event-1', 'listener')).rejects.toThrow('operations binding');

		const error = await Promise.resolve(list()).catch((cause: unknown) => cause);

		if (!(error instanceof AggregateError)) {
			throw new Error('Expected both command and shutdown failures');
		}

		expect(error.errors).toHaveLength(2);
		expect(error.errors[0]).toHaveProperty(
			'message',
			expect.stringContaining('operations binding'),
		);
		expect(error.errors[1]).toHaveProperty('message', expect.stringContaining('shutdown'));
	} finally {
		log.mockRestore();
		await rm(root, { recursive: true, force: true });
	}
});

test('outbox triage forwards bounded limits and exact delivery identities through one owner per call', async () => {
	const output = captureConsole();

	const deliveries = [
		{
			eventId: 'event-17',
			listenerName: 'inventory.adjust',
			attempts: 3,
			maxAttempts: 3,
			errorCode: null,
		},
	];

	const operations = {
		getDelivery: async () => null,
		listFailed: spyOn({ list: async (_limit?: number) => deliveries }, 'list'),
		listUnregistered: spyOn(
			{ list: async (): Promise<UnregisteredOutboxDeliveries[]> => [] },
			'list',
		),
		retry: spyOn(
			{
				retry: async (id: string, listener: string) =>
					id === '-event-17' && listener === 'inventory.adjust',
			},
			'retry',
		),
		forget: spyOn(
			{
				forget: async (_listener: string, _id?: string) => ({
					forgotten: 0,
					running: 0,
					registered: 0,
				}),
			},
			'forget',
		),
		pruneCompleted: async () => 0,
	};

	const boots: ReturnType<typeof createApplication>[] = [];

	const boot = async () => {
		const application = createApplication({ providers: [] });

		boots.push(application);
		await application.start();

		return { application, outboxOperations: operations };
	};

	try {
		const { outboxFailedCommand: list, outboxRetryCommand: retry } =
			createOutboxFailedCommands(boot);

		for (const args of [
			['0'],
			['1e2'],
			[String(MAX_FAILED_OUTBOX_DELIVERIES + 1)],
			['1', 'extra'],
		]) {
			await expect(list(...args)).rejects.toThrow('outbox:failed takes at most one limit');
		}

		await expect(retry('event 17', 'inventory.adjust')).rejects.toThrow(
			'outbox:retry takes one event id and one listener name',
		);
		expect(boots).toEqual([]);

		await list(String(MAX_FAILED_OUTBOX_DELIVERIES));
		expect(operations.listFailed).toHaveBeenCalledWith(MAX_FAILED_OUTBOX_DELIVERIES);
		expect(output.logs).toEqual(['event-17 inventory.adjust (3/3 attempts) unknown']);
		await expect(retry('missing', 'inventory.adjust')).rejects.toThrow(
			'Failed outbox delivery not found.',
		);
		expect(output.logs).toHaveLength(1);
		await retry('-event-17', 'inventory.adjust');
		expect(operations.retry.mock.calls).toEqual([
			['missing', 'inventory.adjust'],
			['-event-17', 'inventory.adjust'],
		]);
		expect(output.logs.at(-1)).toBe('Requeued -event-17 for inventory.adjust.');
		expect(boots.map(({ state }) => state.phase)).toEqual(['stopped', 'stopped', 'stopped']);
	} finally {
		output.restore();
		await Promise.all(boots.map((application) => application.stop()));
	}
});

/** The outbox commands over an application whose outbox answers with `answers`. */
function commandsWith(answers: Partial<OutboxCommandOperations>) {
	return createOutboxFailedCommands(async () => {
		const application = createApplication({ providers: [] });

		await application.start();

		return {
			application,
			outboxOperations: {
				getDelivery: async () => null,
				listFailed: async () => [],
				listUnregistered: async () => [],
				retry: async () => false,
				forget: async () => ({ forgotten: 0, running: 0, registered: 0 }),
				pruneCompleted: async () => 0,
				...answers,
			},
		};
	});
}

test('outbox:failed lists what waits for a listener that is not registered, with its age', async () => {
	const waiting = { listenerName: 'receipt', event: 'order.placed', count: 2 };

	const { outboxFailedCommand: list } = commandsWith({
		listUnregistered: async () => [
			{ ...waiting, oldestAgeMs: 49 * 3_600_000 },
			{ ...waiting, oldestAgeMs: 3 * 3_600_000 },
			{ ...waiting, oldestAgeMs: 90_000 },
		],
	});

	const output = captureConsole();

	try {
		await list();
		expect(output.logs).toEqual([
			'No failed outbox deliveries.',
			'Waiting for a listener that is not registered. Register it, or use outbox:forget:',
			'receipt for order.placed: 2, oldest 2 d',
			'receipt for order.placed: 2, oldest 3 h',
			'receipt for order.placed: 2, oldest 1 min',
		]);
	} finally {
		output.restore();
	}
});

test('outbox:forget takes one delivery or one listener and says what it kept', async () => {
	const forget = spyOn(
		{
			forget: async (listener: string, _eventId?: string) => ({
				forgotten: listener === 'receipt' ? 3 : 0,
				running: listener === 'idle' ? 0 : 1,
				registered: listener === 'idle' ? 0 : 2,
			}),
		},
		'forget',
	);

	const { outboxForgetCommand: command } = commandsWith({ forget });

	const output = captureConsole();

	try {
		for (const args of [
			[],
			['event-1'],
			['event 1', 'receipt'],
			['event-1', 'receipt', 'extra'],
			['--listener='],
			['--listener=receipt', 'extra'],
			['event-1', '--listener', 'receipt'],
		]) {
			await expect(command(...args)).rejects.toThrow('outbox:forget takes one event id and one');
		}

		await expect(command('--listener')).rejects.toThrow('argument missing');
		expect(forget).not.toHaveBeenCalled();
		await command('event-1', 'receipt');
		await command('--listener', 'receipt');
		await command('--listener=receipt');
		expect(forget.mock.calls).toEqual([
			['receipt', 'event-1'],
			['receipt', undefined],
			['receipt', undefined],
		]);
		expect(output.logs.at(-1)).toBe(
			'Deleted 3 outbox delivery(s) for receipt. A worker is running 1. 2 may still be delivered: "receipt" is registered.',
		);
		await expect(command('event-1', 'idle')).rejects.toThrow(
			'No outbox delivery was deleted. None is left.',
		);
		await expect(command('event-1', 'busy')).rejects.toThrow(
			'No outbox delivery was deleted. A worker is running 1.',
		);
	} finally {
		output.restore();
	}
});
