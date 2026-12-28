import type { Application } from '#core/contracts/application';
import { maskSensitiveText } from '#core/logging/logger';
import { assertFailedJobId, failedJobReason } from '#core/queue/failedJobService';
import type { QueueCapabilities } from '#core/queue/index';
import type { JobRegistry } from '#core/queue/jobRegistry';
import type { QueueQuarantine } from '#core/queue/queueQuarantine';
import type { QueueInvocation, QueueServices } from '#core/queue/queueServices';
import type { QueueWorkerConnectionMetrics } from '#core/queue/queueWorkerTransport';
import type { FailedJobId, FailedJobRecord } from '#core/queue/types';

import { bootCommand } from './projectCommands.ts';
import { printListing } from './textTable.ts';
import type { CommandInput, StrataAppConfig } from './types.ts';
import { withApplication } from './withApplication.ts';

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

/** Limit what reaches a terminal and neutralize control characters, including direction changes. */
function displayLine(text: string): string {
	const line = /^[^\r\n\u0085\u2028\u2029]{0,240}/u.exec(text)?.[0] ?? '';

	const next = text[line.length];

	const truncated = next !== undefined && !/[\r\n\u0085\u2028\u2029]/u.test(next);

	return line.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim() + (truncated ? '…' : '');
}

type FailedJobDiagnostic = Awaited<ReturnType<QueueServices['findFailure']>>;

/** One row, fit for a terminal. */
function failedJobRow(job: FailedJobDiagnostic) {
	return {
		id: String(job.id),
		job: displayLine(job.job_name) || '[unnamed]',
		failedAt: job.failed_at.toISOString(),
		jobId: displayLine(job.job_id),
		reason: failedJobReason(job.exception),
	};
}

async function queueFailedCommand(
	boot: QueueFailedBoot,
	id?: string,
	{ json = false } = {},
): Promise<void> {
	if (id !== undefined) {
		try {
			assertFailedJobId(id);
		} catch {
			throw new Error('queue:failed takes a positive integer failed job id.');
		}

		await withApplication(boot, async ({ queueServices }) => {
			const job = await queueServices.findFailure(id);

			const row = failedJobRow(job);

			const prefix = `${row.reason}\n`;

			const text = job.exception.startsWith(prefix)
				? job.exception.slice(prefix.length)
				: job.exception;

			// An exception may carry credentials: one bounded line of it, masked as a log line is.
			const message = displayLine(maskSensitiveText(text)) || 'No exception message recorded.';

			if (json) {
				console.log(JSON.stringify({ ...row, message }, null, 2));

				return;
			}

			console.log(`#${row.id} ${row.job} failed at ${row.failedAt} [${row.jobId}] ${row.reason}`);
			console.log('The failure message can hold personal data:');
			console.log(message);
		});

		return;
	}

	await withApplication(boot, async ({ queueServices }) => {
		printListing((await queueServices.listRecent()).map(failedJobRow), {
			json,
			headers: ['id', 'job', 'failed at', 'job id', 'reason'],
			cells: (row) => [row.id, row.job, row.failedAt, row.jobId, row.reason],
			empty: 'No failed jobs.',
		});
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
	quarantine: QueueRetryQuarantine | undefined,
): Promise<void> {
	if (id === 'all') {
		await withApplication(boot, (app) => retryAll(app, quarantine));

		return;
	}

	try {
		assertFailedJobId(id);
	} catch {
		throw new Error('queue:retry requires a positive integer failed job id, or all.');
	}

	const jobId = BigInt(id) <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(id) : id;

	await withApplication(boot, async (app) => {
		console.log(
			(await replayFailedJob(app, jobId, quarantine))
				? `Enqueued failed job #${jobId}.`
				: `Failed job #${jobId} failed again; recovery record retained.`,
		);
	});
}

async function queueFlushFailedCommand(boot: QueueFailedBoot): Promise<void> {
	await withApplication(boot, async ({ queueServices }) => {
		console.log(`Removed ${await queueServices.flush()} failed job(s).`);
	});
}

const failed = (app: StrataAppConfig, { args, options, environment }: CommandInput) =>
	queueFailedCommand(() => bootCommand(app, environment), args.id, {
		json: options.json === true,
	});

const retry = async (app: StrataAppConfig, input: CommandInput) => {
	const { quarantineOpener } = await import('./queueQuarantine.ts');

	await queueRetryCommand(
		input.args['id|all'],
		() => bootCommand(app, input.environment),
		quarantineOpener(input),
	);
};

const flush = (app: StrataAppConfig, { environment }: CommandInput) =>
	queueFlushFailedCommand(() => bootCommand(app, environment));

export type { QueueCommandApplication, QueueFailedBoot };
export { failed, flush, queueFailedCommand, queueFlushFailedCommand, queueRetryCommand, retry };
