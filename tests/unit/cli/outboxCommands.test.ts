import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MAX_FAILED_OUTBOX_DELIVERIES } from '@getstrata/core/events/outbox';

import { applicationCommands } from '../../../packages/strata-cli/src/applicationCommands';
import { createOutboxFailedCommands } from '../../../packages/strata-cli/src/outboxFailed';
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
					replay: async () => false,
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
export function bootstrapApp({ migrate, mode }) {
	if (migrate !== false || mode !== 'command') throw new Error('unexpected boot options');
	if (stops !== boots) throw new Error('previous owner was not stopped exactly once');
	const attempt = ++boots;
	return {
		application: { stop: async () => ({ successful: ++stops < 3 }) },
		outboxOperations: attempt === 1 ? {
			listFailed: async limit => {
				if (limit !== 4) throw new Error('incorrect limit');
				return [];
			}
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

		const replay = await commands['outbox:replay']?.();

		if (!list || !replay || !commands['outbox:prune']) {
			throw new Error('Missing outbox commands');
		}

		await list('4');

		expect(log).toHaveBeenCalledWith('No failed outbox deliveries.');
		await expect(replay('event-1', 'listener')).rejects.toThrow('operations binding');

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
		replay: spyOn(
			{
				replay: async (id: string, listener: string) =>
					id === '-event-17' && listener === 'inventory.adjust',
			},
			'replay',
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
		const { outboxFailedCommand: list, outboxReplayCommand: replay } =
			createOutboxFailedCommands(boot);

		for (const args of [
			['0'],
			['1e2'],
			[String(MAX_FAILED_OUTBOX_DELIVERIES + 1)],
			['1', 'extra'],
		]) {
			await expect(list(...args)).rejects.toThrow('outbox:failed takes at most one limit');
		}

		await expect(replay('event 17', 'inventory.adjust')).rejects.toThrow(
			'outbox:replay takes one event id and one listener name',
		);
		expect(boots).toEqual([]);

		await list(String(MAX_FAILED_OUTBOX_DELIVERIES));
		expect(operations.listFailed).toHaveBeenCalledWith(MAX_FAILED_OUTBOX_DELIVERIES);
		expect(output.logs).toEqual(['event-17 inventory.adjust (3/3 attempts) unknown']);
		await expect(replay('missing', 'inventory.adjust')).rejects.toThrow(
			'Failed outbox delivery not found.',
		);
		expect(output.logs).toHaveLength(1);
		await replay('-event-17', 'inventory.adjust');
		expect(operations.replay.mock.calls).toEqual([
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
