import {
	installGracefulShutdownSignals,
	LifecycleCoordinator,
} from '@getstrata/core/lifecycle/gracefulShutdown';
import {
	createSchedulerLeaseStore,
	runDueScheduledTasks,
	type Schedule,
	type SchedulerCoordinationSettings,
	schedulerFailures,
	type SchedulerRunOptions,
} from '@getstrata/core/scheduler/schedule';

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
	options: {
		listOnly?: boolean;
		lifecycle?: LifecycleCoordinator;
		timeoutMs?: number;
		ownerTimeoutMs?: () => number | undefined;
		scheduler: ScheduleRunSettings;
		flush?: CloseScheduledApp;
		drain?: CloseScheduledApp;
		/**
		 * The process whose loss, even by SIGKILL, stops the command gracefully, as on SIGTERM:
		 * normally the package runner that started it (`resolveSupervisorPid`).
		 */
		supervisorPid?: number;
	},
) {
	return async function scheduleRunCommand(): Promise<void> {
		const lifecycle =
			options.lifecycle ??
			new LifecycleCoordinator({
				timeoutMs: options.timeoutMs,
				ownerTimeoutMs: options.ownerTimeoutMs,
			});

		if (lifecycle.isShuttingDown) {
			throw new Error('Cannot start scheduling during shutdown.');
		}

		const admission = new AbortController();

		let stopping = false;

		let execution: Promise<void> | undefined;

		const name = `scheduler:${crypto.randomUUID()}`;

		lifecycle.register(
			`${name}:stop`,
			() => {
				stopping = true;
				admission.abort();
			},
			'stop',
		);
		lifecycle.register(
			`${name}:drain`,
			async () => {
				await execution?.catch(() => {});
				await options.drain?.();
			},
			'drain',
		);
		lifecycle.register(
			`${name}:flush`,
			async () => {
				await options.flush?.();
			},
			'flush',
		);
		lifecycle.register(
			`${name}:close`,
			async () => {
				await close?.();
			},
			'close',
		);
		const uninstall = installGracefulShutdownSignals(undefined, lifecycle, {
			supervisorPid: options.supervisorPid,
		});

		let failed = false;

		let failure: unknown;

		try {
			execution = (async () => {
				const schedule = await loadSchedule();

				if (!schedule || typeof schedule.dueTasks !== 'function') {
					throw new TypeError('Schedule boot must return its application-owned Schedule.');
				}

				if (stopping) {
					return;
				}

				// One instant decides what is due and which occurrence runs.
				const now = new Date();

				if (options.listOnly) {
					for (const task of schedule.tasksList()) {
						const next = Bun.cron.parse(task.expression, now);

						console.log(
							`${task.name}  ${task.expression}  next ${next?.toISOString() ?? 'unknown'}`,
						);
					}

					return;
				}

				if (
					schedule.dueOccurrences(
						now,
						options.scheduler.coordination,
						options.scheduler.completedRetentionMs,
					).length === 0
				) {
					console.log('No scheduled tasks due.');

					return;
				}

				let started = 0;

				const { scheduler } = options;

				const owned = scheduler.leaseStore ? undefined : createSchedulerLeaseStore(scheduler);

				try {
					await runDueScheduledTasks(schedule, now, {
						...scheduler,
						leaseStore: scheduler.leaseStore ?? owned,
						signal: admission.signal,
						// Only tasks this process claimed: another runner, an overlapping run or
						// an earlier attempt owns the rest.
						onTaskStart: (task) => {
							started++;
							scheduler.onTaskStart?.(task);
							console.log(`Running scheduled task: ${task.name}`);
						},
					});

					if (started === 0 && !stopping) {
						console.log(
							'No scheduled task started here: each due task already ran or is running elsewhere.',
						);
					}
				} finally {
					owned?.close();
				}
			})();
			await execution;
		} catch (error) {
			const diagnostics = schedulerFailures(error);

			if (diagnostics) {
				console.error(JSON.stringify({ message: 'Scheduled tasks failed', diagnostics }));
			}

			failed = true;
			failure = error;
		}
		try {
			const result = await lifecycle.shutdown('SCHEDULE_FINISHED');

			if (!result.successful) {
				throw new AggregateError(
					[...(failed ? [failure] : []), ...result.errors.map((entry) => entry.error)],
					'Scheduler startup/runtime or shutdown failed.',
				);
			}

			if (failed) {
				throw failure;
			}
		} finally {
			uninstall();
		}
	};
}

export type { CloseScheduledApp, LoadAppSchedule, ScheduleRunSettings };
export { createScheduleRunCommand };
