/** Compiled against source and packed exports; never executed. */
import {
	runDueScheduledTasks,
	Schedule,
	type ScheduledRuns,
	type SchedulerRunOptions,
} from '#core/scheduler/schedule';

export async function schedulerContracts(runs: ScheduledRuns): Promise<void> {
	const schedule = new Schedule().command('* * * * *', 'task', async (context) => {
		const identity: string = context.occurrenceId;

		const when: Date = context.scheduledAt;

		const signal: AbortSignal = context.signal;

		await context.assertOwnership();
		void [identity, when, signal];
	});

	schedule.command('* * * * *', 'report', () => {});
	const options: SchedulerRunOptions = { runs, leaseMs: 30_000 };

	const completed: number = await runDueScheduledTasks(schedule, new Date(), options);

	// @ts-expect-error Lease durations are numbers.
	await runDueScheduledTasks(schedule, new Date(), { ...options, leaseMs: '30000' });
	// @ts-expect-error The caller passes the claims: the runner opens no connection.
	await runDueScheduledTasks(schedule, new Date(), {});
	// @ts-expect-error Options are required.
	await runDueScheduledTasks(schedule, new Date());
	void completed;
}
