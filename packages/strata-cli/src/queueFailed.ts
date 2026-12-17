import type { Application } from '@getstrata/core/contracts/application';
import type { Queue } from '@getstrata/core/queue';
import type { QueueInvocation, QueueServices } from '@getstrata/core/queue/createAppQueue';
import { assertFailedJobId } from '@getstrata/core/queue/failedJobService';
import type { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import type { QueueQuarantine } from '@getstrata/core/queue/queueQuarantine';
import type { QueueWorkerConnectionMetrics } from '@getstrata/core/queue/queueWorkerTransport';
import type { FailedJobRecord } from '@getstrata/core/queue/types';

import type { StrataCommand } from './types.ts';

interface QueueCommandApplication {
	readonly application: Application;
	readonly config?: { readonly shutdownTimeoutMs: number };
	readonly invoke: QueueInvocation;
	readonly queueServices: QueueServices;
	readonly queue: Queue;
	readonly queueReplay?: NonNullable<Queue['replay']>;
	readonly queueRetryFailedJob?: NonNullable<Queue['retryFailedJob']>;
	readonly registry: JobRegistry;
	readonly worker?: {
		start(): Promise<void>;
		/** Redis outage observations for the `queue:work` metrics listener. */
		connectionMetrics?(): QueueWorkerConnectionMetrics | undefined;
	};
}

type QueueFailedBoot = () => QueueCommandApplication | Promise<QueueCommandApplication>;

/** Opens the Redis queue quarantine that `queue:recover-quarantined` reads. */
type QueueRetryQuarantine = () => QueueQuarantine;

async function withQueueApplication<T>(
	boot: QueueFailedBoot,
	work: (app: QueueCommandApplication) => Promise<T>,
): Promise<T> {
	const app = await boot();

	let value: T | undefined;

	const errors: unknown[] = [];

	try {
		value = await work(app);
	} catch (error) {
		errors.push(error);
	}
	try {
		const result = await app.application.stop();

		if (!result.successful) {
			errors.push(new Error('Queue application shutdown did not complete cleanly.'));
		}
	} catch (error) {
		errors.push(error);
	}

	if (errors.length === 1) {
		throw errors[0];
	}

	if (errors.length) {
		throw new AggregateError(errors, 'Queue command or shutdown failed.');
	}

	return value as T;
}

async function queueFailedCommand(boot: QueueFailedBoot): Promise<void> {
	await withQueueApplication(boot, async ({ queueServices }) => {
		const jobs = await queueServices.listRecent();

		if (!jobs.length) {
			console.log('No failed jobs.');
		}

		for (const job of jobs) {
			console.log(`#${job.id} ${job.job_name} failed at ${job.failed_at.toISOString()}`);
		}
	});
}

/**
 * Refuses a failed job that a storage-unavailable quarantine entry would record again. Recovery
 * records the row before it deletes the entry; replaying the row in between would let the next
 * recovery record, and run, the job a second time. Only Streams deliveries carry a delivery key.
 */
async function assertNotQuarantined(
	failedJob: FailedJobRecord,
	quarantine: QueueRetryQuarantine | undefined,
): Promise<void> {
	const deliveryKey = failedJob.delivery_key;

	if (deliveryKey === null || deliveryKey === undefined) {
		return;
	}

	if (!quarantine) {
		throw new Error(
			`Failed job #${failedJob.id} came from a Redis Streams delivery; queue:retry needs the queue quarantine to check it before replaying.`,
		);
	}

	const opened = quarantine();

	let holder: string | null;

	try {
		holder = await opened.holding(deliveryKey);
	} finally {
		opened.close();
	}

	if (holder !== null) {
		throw new Error(
			`Failed job #${failedJob.id} is still held in queue quarantine as ${holder}. Run queue:recover-quarantined --force to finish its recovery, then retry it.`,
		);
	}
}

async function queueRetryCommand(
	id: string | undefined,
	boot: QueueFailedBoot,
	quarantine?: QueueRetryQuarantine,
): Promise<void> {
	try {
		assertFailedJobId(id);
	} catch {
		throw new Error('queue:retry requires a positive integer failed job id.');
	}

	const jobId = BigInt(id) <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(id) : id;

	await withQueueApplication(
		boot,
		async ({ queueServices, queue, queueReplay, queueRetryFailedJob, registry }) => {
			let retained = false;

			await queueServices.retry(jobId, async (failedJob) => {
				await assertNotQuarantined(failedJob, quarantine);

				const job = registry.create(failedJob.job_name);

				if (!job) {
					throw new Error(`Unknown job "${failedJob.job_name}".`);
				}

				registry.track(failedJob.job_name, job);

				const retryInline = queueRetryFailedJob ?? queue.retryFailedJob?.bind(queue);

				if (retryInline) {
					const succeeded = await retryInline(job, failedJob);

					retained = !succeeded;

					return succeeded;
				}

				const options = failedJob.handoff == null ? undefined : { handoff: failedJob.handoff };

				if (failedJob.job_id !== null && failedJob.job_id !== undefined) {
					const replay = queueReplay ?? queue.replay?.bind(queue);

					if (!replay) {
						throw new Error('Configured queue cannot preserve the failed-job identity');
					}

					await replay(job, failedJob.payload, failedJob.job_id, options);
				} else {
					await queue.dispatch(job, failedJob.payload, options);
				}

				return true;
			});
			console.log(
				retained
					? `Failed job #${jobId} failed again; recovery record retained.`
					: `Enqueued failed job #${jobId}.`,
			);
		},
	);
}

async function queueFlushFailedCommand(boot: QueueFailedBoot, ...args: string[]): Promise<void> {
	if (args.length !== 1 || args[0] !== '--force') {
		throw new Error('queue:flush-failed requires exactly one --force option to confirm deletion.');
	}

	await withQueueApplication(boot, async ({ queueServices }) => {
		console.log(`Removed ${await queueServices.flush()} failed job(s).`);
	});
}

function createQueueFailedCommands(
	boot: QueueFailedBoot,
	quarantine: QueueRetryQuarantine,
): {
	queueFailedCommand: StrataCommand;
	queueRetryCommand: StrataCommand;
	queueFlushFailedCommand: StrataCommand;
} {
	return {
		queueFailedCommand: () => queueFailedCommand(boot),
		queueRetryCommand: (id?: string) => queueRetryCommand(id, boot, quarantine),
		queueFlushFailedCommand: (...args) => queueFlushFailedCommand(boot, ...args),
	};
}

export type { QueueCommandApplication, QueueFailedBoot, QueueRetryQuarantine };
export {
	createQueueFailedCommands,
	queueFailedCommand,
	queueFlushFailedCommand,
	queueRetryCommand,
	withQueueApplication,
};
