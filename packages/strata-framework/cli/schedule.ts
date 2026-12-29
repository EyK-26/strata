import type { OwnedScheduledRuns } from '#bootstrap/schedule';
import { resolveShutdownTimeoutMs, resolveSupervisorPid } from '#core/lifecycle/gracefulShutdown';
import { nextScheduleRun } from '#core/scheduler/osCron';
import { runDueScheduledTasks, type Schedule, SchedulerRunError } from '#core/scheduler/schedule';

import { type LongCommandProcess, runLongCommand, stopApplication } from './longCommand';
import { bootCommand } from './projectCommands.ts';
import { printListing } from './textTable.ts';
import type { CommandInput, StrataAppConfig } from './types.ts';

/** What the command needs of a booted application. */
interface ScheduledApp {
	schedule(): Schedule | Promise<Schedule>;
	/** Opened for a run that has something due, and closed after it. */
	openScheduledRuns(): OwnedScheduledRuns;
}

type CloseScheduledApp = () => void | Promise<void>;

/**
 * A finished minute closes all earlier ones, so a host whose clock is further ahead of the
 * database's than this runs nothing.
 */
const MAX_CLOCK_AHEAD_MS = 60_000;

function createScheduleRunCommand(
	boot: () => ScheduledApp | Promise<ScheduledApp>,
	close?: CloseScheduledApp,
	options: LongCommandProcess & {
		listOnly?: boolean;
		json?: boolean;
		ownerTimeoutMs?: () => number | undefined;
	} = {},
) {
	const run = async (stopping: AbortSignal): Promise<void> => {
		const app = await boot();

		const schedule = await app.schedule();

		if (stopping.aborted) {
			return;
		}

		// One instant decides what is due and which occurrence runs.
		const now = new Date();

		if (options.listOnly) {
			const tasks = schedule.tasksList().map(({ name, expression }) => ({
				name,
				expression,
				next: nextScheduleRun(expression, now)?.toISOString() ?? 'unknown',
			}));

			printListing(tasks, {
				json: options.json === true,
				headers: ['name', 'expression', 'next'],
				cells: ({ name, expression, next }) => [name, expression, next],
				empty: 'No scheduled tasks.',
			});

			return;
		}

		if (schedule.dueOccurrences(now).length === 0) {
			console.log('No scheduled tasks due.');

			return;
		}

		let started = 0;

		const runs = app.openScheduledRuns();

		try {
			const ahead = now.getTime() - (await runs.now()).getTime();

			if (ahead > MAX_CLOCK_AHEAD_MS) {
				throw new Error(
					`This host's clock is ${Math.round(ahead / 1000)} s ahead of the database's. No scheduled task ran.`,
				);
			}

			await runDueScheduledTasks(schedule, now, {
				runs,
				signal: stopping,
				// Only tasks this process claimed: another runner, an overlapping run or
				// an earlier attempt owns the rest.
				onTaskStart: (task) => {
					started++;
					console.log(`Running scheduled task: ${task.name}`);
				},
			});

			if (started === 0 && !stopping.aborted) {
				console.log(
					'No scheduled task started here: each due task already ran or is running elsewhere.',
				);
			}
		} finally {
			await runs.close();
		}
	};

	return function scheduleRunCommand(): Promise<void> {
		return runLongCommand('schedule:run', {
			...options,
			work: async (stopping) => {
				try {
					await run(stopping);
				} catch (error) {
					if (error instanceof SchedulerRunError) {
						const { diagnostics } = error;

						console.error(JSON.stringify({ message: 'Scheduled tasks failed', diagnostics }));
					}

					throw error;
				}
			},
			close: async () => {
				await close?.();
			},
		});
	};
}

/** `schedule:run`, or `schedule:list` with `listOnly`, in the application booted for commands. */
function scheduleCommand(listOnly: boolean) {
	return async (
		project: StrataAppConfig,
		{ options, environment }: CommandInput,
	): Promise<void> => {
		let app: Awaited<ReturnType<typeof bootCommand>> | undefined;

		const boot = () => bootCommand(project, environment);

		await createScheduleRunCommand(
			async () => (app = await boot()),
			async () => {
				if (app) {
					await stopApplication(app.application);
				}
			},
			{
				listOnly,
				json: options.json === true,
				timeoutMs: resolveShutdownTimeoutMs(environment),
				ownerTimeoutMs: () => app?.config?.shutdownTimeoutMs,
				supervisorPid: resolveSupervisorPid(environment, process.ppid),
			},
		)();
	};
}

const run = scheduleCommand(false);

const list = scheduleCommand(true);

export { createScheduleRunCommand, list, run };
