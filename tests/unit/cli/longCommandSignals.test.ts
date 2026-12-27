import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';

import { runOutboxWorkerCommand } from '#cli/outboxWorker';
import type { QueueCommandApplication } from '#cli/queueFailed';
import { runQueueWorkerCommand } from '#cli/queueWorker';
import { createScheduleRunCommand } from '#cli/schedule';
import { Schedule } from '#core/scheduler/schedule';

const exits: number[] = [];

const originalExit = process.exit;

let errors: ReturnType<typeof spyOn<Console, 'error'>>;

beforeEach(() => {
	exits.length = 0;
	process.exit = ((code?: number) => {
		exits.push(code ?? 0);
	}) as typeof process.exit;
	errors = spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
	process.exit = originalExit;
	errors.mockRestore();
});

/** A boot that receives SIGTERM and then fails. */
async function failingBoot(): Promise<never> {
	process.emit('SIGTERM');
	await Bun.sleep(5);
	throw new Error('boot failed after the signal');
}

const commands = {
	'queue:work': () => runQueueWorkerCommand({ boot: failingBoot }),
	'outbox:work': () => runOutboxWorkerCommand({ boot: failingBoot }),
	'schedule:run': () =>
		createScheduleRunCommand(failingBoot, undefined, {
			ownerTimeoutMs: () => undefined,
			scheduler: { coordination: 'single-runner', namespace: 'test:schedule' },
		})(),
};

describe('long-running commands and signals', () => {
	for (const [name, run] of Object.entries(commands)) {
		test(`${name}: a boot that fails after a signal exits 1 and prints its error`, async () => {
			await expect(run()).rejects.toThrow('boot failed after the signal');
			await Bun.sleep(5);

			expect(exits).toEqual([1]);
			expect(errors.mock.calls.flat().join('\n')).toContain('boot failed after the signal');
		});
	}

	test('queue:work starts no worker after a signal that arrived during boot', async () => {
		let started = false;

		await runQueueWorkerCommand({
			boot: async () => {
				process.emit('SIGTERM');

				return {
					application: { stop: async () => ({ successful: true, snapshot: { errors: [] } }) },
					worker: {
						start: async () => {
							started = true;
						},
						stop: async () => {},
					},
				} as unknown as QueueCommandApplication;
			},
		});
		await Bun.sleep(5);

		expect(started).toBe(false);
		expect(exits).toEqual([0]);
	});

	test('schedule:run runs no task after a signal that arrived during boot', async () => {
		let ran = false;

		await createScheduleRunCommand(
			() => {
				process.emit('SIGTERM');

				return new Schedule().command('* * * * *', 'probe', () => {
					ran = true;
				});
			},
			undefined,
			{ scheduler: { coordination: 'single-runner', namespace: 'test:schedule' } },
		)();
		await Bun.sleep(5);

		expect(ran).toBe(false);
		expect(exits).toEqual([0]);
	});

	test('queue:work leaves a failure to stop its worker to the run it waits for', async () => {
		const stopping = Promise.withResolvers<void>();

		await runQueueWorkerCommand({
			boot: () =>
				({
					application: { stop: async () => ({ successful: true, snapshot: { errors: [] } }) },
					worker: {
						start: async () => {
							process.emit('SIGTERM');
							await stopping.promise;
						},
						stop: async () => {
							stopping.resolve();
							throw new Error('stop failed');
						},
					},
				}) as unknown as QueueCommandApplication,
		});
		await Bun.sleep(5);

		expect(exits).toEqual([0]);
	});

	test('queue:work stops the application only after the work in hand has finished', async () => {
		const trace: string[] = [];

		const started = Promise.withResolvers<void>();

		const inHand = Promise.withResolvers<void>();

		const running = runQueueWorkerCommand({
			boot: () =>
				({
					application: {
						stop: async () => {
							trace.push('application stopped');

							return { successful: true, snapshot: { errors: [] } };
						},
					},
					worker: {
						start: async () => {
							started.resolve();
							await inHand.promise;
							trace.push('work finished');
						},
						stop: async () => {
							trace.push('no new work');
						},
					},
				}) as unknown as QueueCommandApplication,
		});

		await started.promise;
		process.emit('SIGTERM');
		await Bun.sleep(5);
		expect(trace).toEqual(['no new work']);

		inHand.resolve();
		await running;
		await Bun.sleep(5);

		expect(trace).toEqual(['no new work', 'work finished', 'application stopped']);
		expect(exits).toEqual([0]);
	});

	for (const [ending, stop] of Object.entries({
		ends: async () => ({ successful: true, snapshot: { errors: [] } }),
		'does not end': () => new Promise<never>(() => {}),
	})) {
		test(`queue:work prints a run that fails after a signal, when the application stop ${ending}`, async () => {
			await expect(
				runQueueWorkerCommand({
					timeoutMs: 100,
					boot: () =>
						({
							application: { stop },
							worker: {
								start: async () => {
									process.emit('SIGTERM');
									await Bun.sleep(5);
									throw new Error('work failed after the signal');
								},
								stop: async () => {},
							},
						}) as unknown as QueueCommandApplication,
				}),
			).rejects.toThrow();
			await Bun.sleep(5);

			expect(exits).toEqual([1]);
			expect(errors.mock.calls.flat().join('\n')).toContain('work failed after the signal');
		});
	}
});
