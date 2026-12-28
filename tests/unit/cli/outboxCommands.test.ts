import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { OutboxCommandOperations } from '#bootstrap/application';
import {
	MAX_FAILED_OUTBOX_DELIVERIES,
	type UnregisteredOutboxDeliveries,
} from '#core/events/outbox/index';

import { createApplication } from '../../../src/core/runtime/application';
import { loadedCommands } from '../../helpers/commandLine';
import { writeFakeApplication } from '../../helpers/fakeApplication';
import { commandsOver } from '../../helpers/operatorCommands';

import { captureConsole } from './helpers';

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
		application: { stop: async () => ({ successful: ++stops < 4, snapshot: { errors: [] } }) },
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

		const commands = loadedCommands({
			root,
			application: await writeFakeApplication(root, 'application.mjs'),
		});

		const list = await commands['outbox:failed']?.();

		const retry = await commands['outbox:retry']?.();

		const forget = await commands['outbox:forget']?.();

		if (!list || !retry || !forget) {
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
	};

	const boots: ReturnType<typeof createApplication>[] = [];

	const boot = async () => {
		const application = createApplication({ providers: [] });

		boots.push(application);
		await application.start();

		return { application, outboxOperations: operations };
	};

	try {
		const run = commandsOver(boot);

		const list = (...argv: string[]) => run('outbox:failed', ...argv);

		const retry = (...argv: string[]) => run('outbox:retry', ...argv);

		for (const args of [
			['0'],
			['1e2'],
			[String(MAX_FAILED_OUTBOX_DELIVERIES + 1)],
			['1', 'extra'],
		]) {
			await expect(list(...args)).rejects.toThrow(/takes at most one limit|too many arguments/);
		}

		await expect(retry('event 17', 'inventory.adjust')).rejects.toThrow(
			/takes one event id and one listener name|requires <event-id>|too many arguments/,
		);
		expect(boots).toEqual([]);

		await list(String(MAX_FAILED_OUTBOX_DELIVERIES));
		expect(operations.listFailed).toHaveBeenCalledWith(MAX_FAILED_OUTBOX_DELIVERIES);
		expect(output.logs).toEqual([
			[
				'  event     listener          attempts  error',
				'  event-17  inventory.adjust  3/3       unknown',
			].join('\n'),
		]);
		output.logs.length = 0;
		await list('--json');
		expect(JSON.parse(output.logs.join(''))).toEqual({
			failed: [{ ...deliveries[0], errorCode: 'unknown' }],
			waiting: [],
		});
		await expect(retry('missing', 'inventory.adjust')).rejects.toThrow(
			'Failed outbox delivery not found.',
		);
		expect(output.logs).toHaveLength(1);
		await retry('--', '-event-17', 'inventory.adjust');
		expect(operations.retry.mock.calls).toEqual([
			['missing', 'inventory.adjust'],
			['-event-17', 'inventory.adjust'],
		]);
		expect(output.logs.at(-1)).toBe('Requeued -event-17 for inventory.adjust.');
		expect(boots.map(({ state }) => state.phase)).toEqual(Array(4).fill('stopped'));
	} finally {
		output.restore();
		await Promise.all(boots.map((application) => application.stop()));
	}
});

/** The outbox commands over an application whose outbox answers with `answers`. */
function commandsWith(answers: Partial<OutboxCommandOperations>) {
	return commandsOver(async () => {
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
				...answers,
			},
		};
	});
}

test('outbox:failed lists what waits for a listener that is not registered, with its age', async () => {
	const waiting = { listenerName: 'receipt', event: 'order.placed', count: 2 };

	const run = commandsWith({
		listUnregistered: async () => [
			{ ...waiting, oldestAgeMs: 49 * 3_600_000 },
			{ ...waiting, oldestAgeMs: 3 * 3_600_000 },
			{ ...waiting, oldestAgeMs: 90_000 },
		],
	});

	const output = captureConsole();

	try {
		await run('outbox:failed');
		expect(output.logs).toEqual([
			'No failed outbox deliveries.',
			'Waiting for a listener that is not registered. Register it, or use outbox:forget:',
			[
				'  listener  event         deliveries  oldest',
				'  receipt   order.placed  2           2 d',
				'  receipt   order.placed  2           3 h',
				'  receipt   order.placed  2           1 min',
			].join('\n'),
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

	const run = commandsWith({ forget });

	const command = (...argv: string[]) => run('outbox:forget', ...argv);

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
			await expect(command(...args)).rejects.toThrow(
				/takes one event id and one|too many arguments|Missing value/,
			);
		}

		await expect(command('--listener')).rejects.toThrow('Missing value');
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
