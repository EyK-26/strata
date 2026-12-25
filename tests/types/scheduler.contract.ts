/** Compiled against source and packed exports; never executed. */
import {
	createSchedulerLeaseStore,
	Schedule,
	type SchedulerCoordinationSettings,
	type SchedulerLeaseStore,
	type SchedulerRunOptions,
} from '@getstrata/core';
import { runDueScheduledTasks } from '@getstrata/core/scheduler/schedule';

export async function schedulerContracts(store: SchedulerLeaseStore): Promise<void> {
	const schedule = new Schedule().command('* * * * *', 'task', async (context) => {
		const identity: string = context.occurrenceId;

		const when: Date = context.scheduledAt;

		const signal: AbortSignal = context.signal;

		await context.assertOwnership();
		void [identity, when, signal];
	});

	schedule.command('* * * * *', 'report', () => {});
	const options: SchedulerRunOptions = {
		coordination: 'redis',
		namespace: 'app:schedule',
		leaseStore: store,
		leaseMs: 30_000,
	};

	const completed: number = await runDueScheduledTasks(schedule, new Date(), options);

	// @ts-expect-error Unsupported coordination mode.
	await runDueScheduledTasks(schedule, new Date(), { coordination: 'fallback', namespace: 'app' });
	// @ts-expect-error Lease durations are numbers.
	await runDueScheduledTasks(schedule, new Date(), { ...options, leaseMs: '30000' });
	// @ts-expect-error The caller chooses the coordination and namespace: none is read from the environment.
	await runDueScheduledTasks(schedule, new Date(), { leaseStore: store });
	// @ts-expect-error Options are required.
	await runDueScheduledTasks(schedule, new Date());

	const settings: SchedulerCoordinationSettings = {
		coordination: 'redis',
		namespace: 'app:schedule',
		redisUrl: 'redis://cache:6379',
	};

	const owned = createSchedulerLeaseStore(settings);

	owned?.close();
	void completed;
}
