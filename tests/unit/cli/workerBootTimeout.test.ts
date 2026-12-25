import { expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';

import { applicationCommands } from '../../../packages/strata-cli/src/applicationCommands';
import { runOutboxWorkerCommand } from '../../../packages/strata-cli/src/outboxWorker';
import { runQueueWorkerCommand } from '../../../packages/strata-cli/src/queueWorker';
import { createScheduleRunCommand } from '../../../packages/strata-cli/src/schedule';
import { restoreEnvVar } from '../../helpers/restoreEnv';

test('worker entrypoints supply the validated shutdown budget before boot publishes an owner', async () => {
	const previous = process.env.SHUTDOWN_TIMEOUT_MS;

	const root = import.meta.dir;

	const application = join(root, 'missing-bootstrap.ts');

	const timers = spyOn(globalThis, 'setTimeout');

	try {
		const commands = applicationCommands({ root, application });

		for (const name of ['queue:work', 'outbox:work', 'schedule:run']) {
			const load = commands[name];

			if (!load) {
				throw new Error(`Missing worker command ${name}`);
			}

			const run = await load();

			process.env.SHUTDOWN_TIMEOUT_MS = '1234';
			timers.mockClear();
			const failure = await Promise.resolve(run()).catch((error: unknown) => error);

			const boot = failure instanceof AggregateError ? failure.errors[0] : failure;

			expect(boot).toBeInstanceOf(Error);
			expect((boot as Error).message).toContain('missing-bootstrap');
			expect(timers.mock.calls.map((call) => call[1])).toContain(1484);

			process.env.SHUTDOWN_TIMEOUT_MS = 'invalid';
			await expect((async () => run())()).rejects.toThrow('SHUTDOWN_TIMEOUT_MS');
		}
	} finally {
		timers.mockRestore();
		restoreEnvVar('SHUTDOWN_TIMEOUT_MS', previous);
	}
});

test('custom worker owners remain independent of invalid ambient shutdown configuration', async () => {
	const previous = process.env.SHUTDOWN_TIMEOUT_MS;

	const failure = new Error('boot failure');

	const boot = () => {
		throw failure;
	};

	try {
		process.env.SHUTDOWN_TIMEOUT_MS = 'invalid';
		await expect(runQueueWorkerCommand({ boot })).rejects.toBe(failure);
		// Every worker command rejects with the boot failure itself.
		await expect(runOutboxWorkerCommand({ boot })).rejects.toBe(failure);
		await expect(
			createScheduleRunCommand(boot, undefined, {
				ownerTimeoutMs: () => undefined,
				scheduler: { coordination: 'single-runner', namespace: 'test:schedule' },
			})(),
		).rejects.toBe(failure);
	} finally {
		restoreEnvVar('SHUTDOWN_TIMEOUT_MS', previous);
	}
});
