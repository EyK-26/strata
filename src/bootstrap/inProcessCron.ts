import type { ResourceSpec } from '@getstrata/core/contracts/application';
import {
	type InProcessCronJob,
	registerInProcessScheduleRunner,
} from '@getstrata/core/scheduler/osCron';
import {
	RedisSchedulerLeaseStore,
	runDueScheduledTasks,
	type Schedule,
	type SchedulerRunOptions,
} from '@getstrata/core/scheduler/schedule';

/** Existing native cron adapter, with instance-owned admission and actual callback drain. */
export function createInProcessCronResource(
	schedule: Schedule,
	options: SchedulerRunOptions,
): ResourceSpec<InProcessCronJob> {
	if (!options.coordination || options.namespace === undefined || options.redisUrl === undefined) {
		throw new TypeError('Cron coordination, namespace and Redis selection must be explicit.');
	}

	const configured = Object.freeze({ ...options, namespace: options.namespace });

	const admission = new AbortController();

	let owned: RedisSchedulerLeaseStore | undefined;

	function leases() {
		if (configured.coordination !== 'redis' || configured.leaseStore || !configured.redisUrl) {
			return configured.leaseStore;
		}

		if (!owned || owned.closed) {
			owned = new RedisSchedulerLeaseStore({
				redisUrl: configured.redisUrl,
				namespace: configured.namespace,
				commandTimeoutMs:
					configured.commandTimeoutMs ??
					Math.min(1000, Math.floor((configured.leaseMs ?? 30000) / 4)),
			});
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
