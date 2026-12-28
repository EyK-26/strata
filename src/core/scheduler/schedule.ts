import { createHash } from 'node:crypto';

import { failureDiagnostics } from '../logging/transportErrorCodes';
import { runLeaseHeartbeat } from '../runtime/leaseHeartbeat';

import { failedSchedule, type TaskDiagnostic } from './failures';

export { SchedulerRunError, schedulerFailures } from './failures';
import { assertScheduleExpression, isScheduleExpressionDue } from './osCron';
import type { ScheduledRun, ScheduledRuns } from './scheduledRuns';

type ScheduledTaskContext = {
	taskName: string;
	occurrenceId: string;
	scheduledAt: Date;
	/** Aborted on loss/uncertainty of lease ownership, not normal admission shutdown. */
	signal: AbortSignal;
	assertOwnership(): Promise<void>;
};

type ScheduledTaskOptions = {
	/** Also run the due minutes of this window that no runner ran. */
	readonly catchUpMinutes?: number;
};

type ScheduledTask = ScheduledTaskOptions & {
	expression: string;
	name: string;
	run: (context: ScheduledTaskContext) => void | Promise<void>;
};

/**
 * What one run needs. The runner reads no environment and opens no connection: the caller
 * passes the claims (`createScheduledRuns`) on the connection it chose.
 */
type SchedulerRunOptions = {
	signal?: AbortSignal;
	runs: ScheduledRuns;
	leaseMs?: number;
	/**
	 * Called when this runner has claimed a task, just before its handler runs. A throw fails
	 * that task like a handler error.
	 */
	onTaskStart?: (task: { readonly name: string; readonly scheduledAt: Date }) => void;
};

class SchedulerLeaseLostError extends Error {
	constructor(taskName: string, options?: ErrorOptions) {
		super(`Scheduler lease lost for task ${taskName}.`, options);
		this.name = 'SchedulerLeaseLostError';
	}
}

class Schedule {
	private readonly tasks: ScheduledTask[] = [];
	command(
		expression: string,
		name: string,
		run: ScheduledTask['run'],
		options: ScheduledTaskOptions = {},
	): this {
		assertScheduleExpression(expression);

		if (typeof run !== 'function') {
			throw new TypeError('Scheduled task handler must be a function.');
		}

		const normalized = name.trim();

		if (
			!normalized ||
			normalized.length > 200 ||
			this.tasks.some((task) => task.name === normalized)
		) {
			throw new TypeError(
				'Scheduled task names must be nonempty and unique (at most 200 characters).',
			);
		}

		if (this.tasks.length >= 4096) {
			throw new RangeError('A schedule supports at most 4096 tasks.');
		}

		const catchUpMinutes = bounded(options.catchUpMinutes ?? 0, 0, 60, 'catchUpMinutes');

		this.tasks.push(
			Object.freeze({
				expression,
				name: normalized,
				run,
				...(catchUpMinutes ? { catchUpMinutes } : {}),
			}),
		);

		return this;
	}
	/** What a run at `now` tries: each task with its due minutes, oldest first. */
	dueOccurrences(now: Date) {
		const current = Math.floor(now.getTime() / 60_000) * 60_000;

		const due: { task: ScheduledTask; occurrences: number[] }[] = [];

		for (const task of this.tasks) {
			const occurrences: number[] = [];

			for (let offset = task.catchUpMinutes ?? 0; offset >= 0; offset--) {
				const occurrence = current - offset * 60_000;

				if (isScheduleExpressionDue(task.expression, new Date(occurrence))) {
					occurrences.push(occurrence);
				}
			}

			if (occurrences.length) {
				due.push({ task, occurrences });
			}
		}

		return due;
	}
	tasksList(): ScheduledTask[] {
		return [...this.tasks];
	}
}

function bounded(value: number, min: number, max: number, name: string): number {
	if (!Number.isSafeInteger(value) || value < min || value > max) {
		throw new RangeError(`Invalid scheduler ${name}.`);
	}

	return value;
}

async function runDueScheduledTasks(
	schedule: Schedule,
	now: Date,
	options: SchedulerRunOptions,
): Promise<number> {
	const timestamp = now.getTime();

	if (!Number.isFinite(timestamp)) {
		throw new TypeError('Invalid scheduler date.');
	}

	// Checked even when nothing is due, so a misconfigured runner fails at once.
	const leaseMs = bounded(options.leaseMs ?? 30_000, 100, 3_600_000, 'leaseMs');

	const due = schedule.dueOccurrences(now);

	if (!due.length || options.signal?.aborted) {
		return 0;
	}

	const { runs } = options;

	let completed = 0;

	const errors: unknown[] = [];

	const failedTasks: string[] = [];

	const diagnostics: TaskDiagnostic[] = [];

	const recordFailure = (task: ScheduledTask, error: unknown, stage: string) => {
		diagnostics.push({
			taskName: task.name,
			stage,
			...failureDiagnostics(error),
		});
		failedTasks.push(task.name);
		errors.push(error);
	};

	const attempt = async (task: ScheduledTask, run: ScheduledRun) => {
		const { occurrence } = run;

		const controller = new AbortController();

		let lost: SchedulerLeaseLostError | undefined;

		const lose = (cause?: unknown) => {
			lost ??= new SchedulerLeaseLostError(task.name, { cause });
			controller.abort(lost);

			return lost;
		};

		const heartbeat = runLeaseHeartbeat({
			leaseMs,
			renew: () => runs.renew(run, leaseMs),
			onLost: (loss) =>
				lose(
					loss.reason === 'failed'
						? loss.error
						: loss.reason === 'expired'
							? new Error('No renewal confirmed the scheduler lease in time.')
							: undefined,
				),
		});

		let stage = 'handler';

		try {
			options.onTaskStart?.({ name: task.name, scheduledAt: new Date(occurrence) });
			await task.run({
				taskName: task.name,
				occurrenceId: createHash('sha256')
					.update(JSON.stringify([task.name, occurrence]))
					.digest('hex'),
				scheduledAt: new Date(occurrence),
				signal: controller.signal,
				async assertOwnership() {
					// Recheck after the await: its continuation may run after the local deadline.
					if (lost || !(await heartbeat.confirm()) || !heartbeat.check()) {
						throw lost ?? lose();
					}
				},
			});
			stage = 'lease completion';
			await heartbeat.stop();

			if (!heartbeat.check() || lost || !(await runs.finish(run))) {
				throw lost ?? lose();
			}

			completed++;
		} catch (error) {
			await heartbeat.stop();
			recordFailure(task, error, lost ? 'lease ownership' : stage);
			// The occurrence was attempted. Finish it so that no runner starts it again
			// (a failure that releases it would let each replica retry it in turn).
			try {
				await runs.finish(run);
			} catch (recordError) {
				recordFailure(task, recordError, 'failure recording');
			}
		}
	};

	for (const { task, occurrences } of due) {
		let open = occurrences;

		try {
			// One claim after another, oldest first. A refusal ends the task here: whoever holds
			// it goes on to the later minutes, so that none is finished ahead of an earlier one.
			while (open.length && !options.signal?.aborted) {
				const run = await runs.claim(task.name, open, leaseMs);

				if (!run) {
					break;
				}

				if (options.signal?.aborted) {
					await runs.release(run);
					break;
				}

				open = open.filter((minute) => minute > run.occurrence);
				await attempt(task, run);
			}
		} catch (error) {
			recordFailure(task, error, 'lease coordination');
		}
	}

	if (errors.length > 0) {
		// Keep original failure identities (including secondary release errors) for callers.
		throw failedSchedule(errors, failedTasks, diagnostics);
	}

	return completed;
}

export type { ScheduledRun, ScheduledRuns, ScheduledRunsQuery } from './scheduledRuns';
export { createScheduledRuns } from './scheduledRuns';
export type { ScheduledTaskContext, ScheduledTaskOptions, SchedulerRunOptions };
export { runDueScheduledTasks, Schedule, SchedulerLeaseLostError };

function wallTime(time: string) {
	if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
		throw new RangeError('Expected scheduler wall time in HH:mm format.');
	}

	return `${Number(time.slice(3))} ${Number(time.slice(0, 2))}`;
}

/** Calendar expressions usable with command, task and forEachWorkspace. */
export const every = Object.freeze({
	minutes(step: number) {
		if (60 % bounded(step, 1, 59, 'minute interval') !== 0) {
			throw new RangeError('A minute interval must divide one hour evenly.');
		}

		return `*/${step} * * * *`;
	},
	hourAt: (minute: number) => `${bounded(minute, 0, 59, 'minute')} * * * *`,
	dayAt: (time: string) => `${wallTime(time)} * * *`,
	weekdayAt: (time: string) => `${wallTime(time)} * * 1-5`,
	weekOn: (weekday: number, time: string) =>
		`${wallTime(time)} * * ${bounded(weekday, 0, 6, 'weekday')}`,
	monthOn: (day: number, time: string) => `${wallTime(time)} ${bounded(day, 1, 31, 'day')} * *`,
});
