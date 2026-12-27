import type { OwnedScheduledRuns } from '#bootstrap/schedule';
import { nextScheduleRun } from '#core/scheduler/osCron';
import { runDueScheduledTasks, type Schedule, schedulerFailures } from '#core/scheduler/schedule';

import { type LongCommandProcess, runLongCommand } from './longCommand';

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
			for (const task of schedule.tasksList()) {
				const next = nextScheduleRun(task.expression, now);

				console.log(`${task.name}  ${task.expression}  next ${next?.toISOString() ?? 'unknown'}`);
			}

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
					const diagnostics = schedulerFailures(error);

					if (diagnostics) {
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

export { createScheduleRunCommand };
