import type { ResourceSpec } from '@getstrata/core/contracts/application';
import {
	type InProcessCronJob,
	registerInProcessScheduleRunner,
} from '@getstrata/core/scheduler/osCron';
import {
	createSchedulerLeaseStore,
	type RedisSchedulerLeaseStore,
	runDueScheduledTasks,
	type Schedule,
	type SchedulerCoordinationSettings,
	type SchedulerRunOptions,
} from '@getstrata/core/scheduler/schedule';

export type InProcessCronSettings = SchedulerCoordinationSettings &
	Omit<SchedulerRunOptions, 'signal' | 'coordination' | 'namespace'>;

/** Existing native cron adapter, with instance-owned admission and actual callback drain. */
export function createInProcessCronResource(
	schedule: Schedule,
	options: InProcessCronSettings,
): ResourceSpec<InProcessCronJob> {
	if (!options.coordination || options.namespace === undefined || options.redisUrl === undefined) {
		throw new TypeError('Cron coordination, namespace and Redis selection must be explicit.');
	}

	const configured = Object.freeze({ ...options });

	// A cron that cannot coordinate fails when it is built, not at each tick.
	if (
		configured.coordination === 'redis' &&
		!configured.leaseStore &&
		!configured.redisUrl?.trim()
	) {
		throw new Error('Redis scheduler coordination requires REDIS_URL.');
	}

	const admission = new AbortController();

	let owned: RedisSchedulerLeaseStore | undefined;

	function leases() {
		if (configured.leaseStore || configured.coordination !== 'redis') {
			return configured.leaseStore;
		}

		if (!owned || owned.closed) {
			owned = createSchedulerLeaseStore(configured);
		}

		return owned;
	}

	const active = new Set<Promise<unknown>>();

	return {
		name: 'scheduler.cron',
		open: () => ({
			ok: true,
			value: registerInProcessScheduleRunner(async () => {
				if (admission.signal.aborted) {
					return;
				}

				const running = runDueScheduledTasks(schedule, new Date(), {
					...configured,
					leaseStore: leases(),
					signal: admission.signal,
				});

				active.add(running);
				try {
					await running;
				} finally {
					active.delete(running);
				}
			}),
		}),
		stop: (job) => {
			admission.abort();
			job.stop();
		},
		drain: async () => {
			await Promise.allSettled([...active]);
		},
		close: () => owned?.close(),
	};
}
