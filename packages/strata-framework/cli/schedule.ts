import {
	createSchedulerLeaseStore,
	runDueScheduledTasks,
	type Schedule,
	type SchedulerCoordinationSettings,
	schedulerFailures,
	type SchedulerRunOptions,
} from '#core/scheduler/schedule';

import { type LongCommandProcess, runLongCommand } from './longCommand';

type LoadAppSchedule = () => Schedule | Promise<Schedule>;

type CloseScheduledApp = () => void | Promise<void>;

/**
 * The coordination the command runs under, read by the caller from its environment. Without a
 * `leaseStore`, Redis coordination opens one from `redisUrl` for the run and closes it after.
 */
type ScheduleRunSettings = SchedulerCoordinationSettings &
	Omit<SchedulerRunOptions, 'signal' | 'coordination' | 'namespace'>;

function createScheduleRunCommand(
	loadSchedule: LoadAppSchedule,
	close: CloseScheduledApp | undefined,
	options: LongCommandProcess & {
		listOnly?: boolean;
		ownerTimeoutMs?: () => number | undefined;
		scheduler: ScheduleRunSettings;
	},
) {
	const run = async (stopping: AbortSignal): Promise<void> => {
		const schedule = await loadSchedule();

		if (!schedule || typeof schedule.dueTasks !== 'function') {
			throw new TypeError('Schedule boot must return its application-owned Schedule.');
		}

		if (stopping.aborted) {
			return;
		}

		// One instant decides what is due and which occurrence runs.
		const now = new Date();

		if (options.listOnly) {
			for (const task of schedule.tasksList()) {
				const next = Bun.cron.parse(task.expression, now);

				console.log(`${task.name}  ${task.expression}  next ${next?.toISOString() ?? 'unknown'}`);
			}

			return;
		}

		const { scheduler } = options;

		if (
			schedule.dueOccurrences(now, scheduler.coordination, scheduler.completedRetentionMs)
				.length === 0
		) {
			console.log('No scheduled tasks due.');

			return;
		}

		let started = 0;

		const owned = scheduler.leaseStore ? undefined : createSchedulerLeaseStore(scheduler);

		try {
			await runDueScheduledTasks(schedule, now, {
				...scheduler,
				leaseStore: scheduler.leaseStore ?? owned,
				signal: stopping,
				// Only tasks this process claimed: another runner, an overlapping run or
				// an earlier attempt owns the rest.
				onTaskStart: (task) => {
					started++;
					scheduler.onTaskStart?.(task);
					console.log(`Running scheduled task: ${task.name}`);
				},
			});

			if (started === 0 && !stopping.aborted) {
				console.log(
					'No scheduled task started here: each due task already ran or is running elsewhere.',
				);
			}
		} finally {
			owned?.close();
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
