import type { Application } from '#core/contracts/application';
import { maskSensitiveText } from '#core/logging/logger';
import { assertFailedJobId, failedJobReason } from '#core/queue/failedJobService';
import type { QueueCapabilities } from '#core/queue/index';
import type { JobRegistry } from '#core/queue/jobRegistry';
import type { QueueQuarantine } from '#core/queue/queueQuarantine';
import type { QueueInvocation, QueueServices } from '#core/queue/queueServices';
import type { QueueWorkerConnectionMetrics } from '#core/queue/queueWorkerTransport';
import type { FailedJobId, FailedJobRecord } from '#core/queue/types';

import type { StrataCommand } from './types.ts';

interface QueueCommandApplication {
	readonly application: Application;
	readonly config?: {
		readonly shutdownTimeoutMs: number;
		readonly appKeyPrefix?: string;
		readonly environment?: string;
		readonly production?: boolean;
	};
	readonly invoke: QueueInvocation;
	readonly queueServices: QueueServices;
	/** `queue:retry` needs `failedJobs`; the other failed-job commands need only the services. */
	readonly queueCapabilities: Pick<QueueCapabilities, 'failedJobs'>;
	readonly registry: JobRegistry;
	readonly worker?: {
		start(): Promise<void>;
		/** Stop taking jobs; `start()` then settles once the jobs in hand have ended. */
		stop(): Promise<void>;
		/** Redis outage observations for the `queue:work` metrics listener. */
		connectionMetrics?(): QueueWorkerConnectionMetrics | undefined;
	};
}

type QueueFailedBoot = () => QueueCommandApplication | Promise<QueueCommandApplication>;

/** Opens the Redis queue quarantine that `queue:recover-quarantined` reads. */
type QueueRetryQuarantine = () => QueueQuarantine;

async function withQueueApplication<T, App extends QueueCommandApplication>(
	boot: () => App | Promise<App>,
	work: (app: App) => Promise<T>,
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

const SHOW_REASON = '--show-reason';

/** Limit what reaches a terminal and neutralize control characters, including direction changes. */
function displayLine(text: string): string {
	const line = /^[^\r\n\u0085\u2028\u2029]{0,240}/u.exec(text)?.[0] ?? '';

	const next = text[line.length];

	const truncated = next !== undefined && !/[\r\n\u0085\u2028\u2029]/u.test(next);

	return line.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim() + (truncated ? '…' : '');
}

type FailedJobDiagnostic = Awaited<ReturnType<QueueServices['findFailure']>>;

function printFailedJob(job: FailedJobDiagnostic, reason = failedJobReason(job.exception)): void {
	const id =
		typeof job.job_id === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(job.job_id)
			? job.job_id
			: 'custom';

	const name = displayLine(job.job_name) || '[unnamed]';

	console.log(`#${job.id} ${name} failed at ${job.failed_at.toISOString()} [${id}] ${reason}`);
}

async function queueFailedCommand(
	boot: QueueFailedBoot,
	args: readonly string[] = [],
): Promise<void> {
	const id = args[0] === SHOW_REASON ? args[1] : args[0];

	if (args.length > 0) {
		if (args.length !== 2 || !args.includes(SHOW_REASON)) {
			throw new Error('Use queue:failed or queue:failed <id> --show-reason.');
		}

		try {
			assertFailedJobId(id);
		} catch {
			throw new Error('queue:failed --show-reason requires a positive integer failed job id.');
		}

		await withQueueApplication(boot, async ({ queueServices }) => {
			const job = await queueServices.findFailure(id);

			const reason = failedJobReason(job.exception);

			const prefix = `${reason}\n`;

			const text = job.exception.startsWith(prefix)
				? job.exception.slice(prefix.length)
				: job.exception;

			printFailedJob(job, reason);
			// An exception may carry credentials: one bounded line of it, masked as a log line is.
			console.log(displayLine(maskSensitiveText(text)) || 'No exception message recorded.');
		});

		return;
	}

	await withQueueApplication(boot, async ({ queueServices }) => {
		const jobs = await queueServices.listRecent();

		if (!jobs.length) {
			console.log('No failed jobs.');
		}

		for (const job of jobs) {
			printFailedJob(job);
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

/** The job is queued, but its record could not be deleted. */
class RecordKeptError extends Error {
	constructor(id: FailedJobId, cause: unknown) {
		super(`Failed job #${id} was queued, but its record could not be deleted.`, { cause });
	}
}

/** Replays one record through the configured queue; false when it failed again and was kept. */
async function replayFailedJob(
	app: QueueCommandApplication,
	id: FailedJobId,
	quarantine: QueueRetryQuarantine | undefined,
): Promise<boolean> {
	const {
		queueServices,
		queueCapabilities: { failedJobs },
		registry,
	} = app;

	// Checked before the row is read, so a refused retry leaves it untouched.
	if (!failedJobs) {
		throw new Error(
			`queue:retry cannot replay failed job #${id}: the configured queue does not replay failed jobs. Bind its replayer to CORE_FAILED_JOB_REPLAYER_TOKEN, or use the framework queue (QUEUE_DRIVER=sync or redis).`,
		);
	}

	let queued = false;

	const replay = queueServices.retry(id, async (failedJob) => {
		await assertNotQuarantined(failedJob, quarantine);

		const job = registry.create(failedJob.job_name);

		if (!job) {
			throw new Error(`Unknown job "${failedJob.job_name}".`);
		}

		registry.track(failedJob.job_name, job);
		queued = await failedJobs.retryFailedJob(job, failedJob);

		return queued;
	});

	await replay.catch((error: unknown) => {
		throw queued ? new RecordKeptError(id, error) : error;
	});

	return queued;
}

/**
 * Every failed job that exists when it starts; one that fails again stays for another run. A record
 * that cannot be deleted after its job was queued ends the run: those after it would stay too.
 */
async function retryAll(
	app: QueueCommandApplication,
	quarantine: QueueRetryQuarantine | undefined,
): Promise<void> {
	const newest = await app.queueServices.newestId();

	let queued = 0;

	let failed = 0;

	try {
		let after: FailedJobId = 0;

		while (newest !== undefined) {
			const ids: FailedJobId[] = await app.queueServices.idsAfter(after, newest);

			for (const id of ids) {
				try {
					if (await replayFailedJob(app, id, quarantine)) {
						queued++;
					} else {
						failed++;
						console.log(`Failed job #${id} failed again.`);
					}
				} catch (error) {
					if (error instanceof RecordKeptError) {
						queued++;

						throw error;
					}

					failed++;
					console.log(
						`Failed job #${id}: ${displayLine(maskSensitiveText(error instanceof Error ? error.message : String(error)))}`,
					);
				}

				after = id;
			}

			if (ids.length === 0) {
				break;
			}
		}
	} finally {
		console.log(`Enqueued ${queued} failed job(s); ${failed} failed.`);
	}

	if (failed > 0) {
		throw new Error(`${failed} failed job(s) could not be retried and are still recorded.`);
	}
}

async function queueRetryCommand(
	id: string | undefined,
	boot: QueueFailedBoot,
	quarantine?: QueueRetryQuarantine,
): Promise<void> {
	if (id === 'all') {
		await withQueueApplication(boot, (app) => retryAll(app, quarantine));

		return;
	}

	try {
		assertFailedJobId(id);
	} catch {
		throw new Error('queue:retry requires a positive integer failed job id, or all.');
	}

	const jobId = BigInt(id) <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(id) : id;

	await withQueueApplication(boot, async (app) => {
		console.log(
			(await replayFailedJob(app, jobId, quarantine))
				? `Enqueued failed job #${jobId}.`
				: `Failed job #${jobId} failed again; recovery record retained.`,
		);
	});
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
		queueFailedCommand: (...args) => queueFailedCommand(boot, args),
		queueRetryCommand: (id?: string) => queueRetryCommand(id, boot, quarantine),
		queueFlushFailedCommand: (...args) => queueFlushFailedCommand(boot, ...args),
	};
}

export type { QueueCommandApplication, QueueFailedBoot };
export {
	createQueueFailedCommands,
	queueFailedCommand,
	queueFlushFailedCommand,
	queueRetryCommand,
	withQueueApplication,
};
