import { runDueScheduledTasks, type Schedule } from '@getstrata/core/scheduler/schedule';

/** Run the real due tasks for a supplied instant, using per-schedule in-memory leases. */
export function runTestSchedule(
	schedule: Schedule,
	now: Date,
	options: { readonly retryFailed?: boolean; readonly signal?: AbortSignal } = {},
): Promise<number> {
	return runDueScheduledTasks(schedule, now, {
		...options,
		coordination: 'single-runner',
		namespace: 'test:schedule',
	});
}
