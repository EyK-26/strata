import type { Application } from '@getstrata/core/contracts/application';
import type { QueueCapabilities } from '@getstrata/core/queue';
import type { QueueInvocation, QueueServices } from '@getstrata/core/queue/createAppQueue';
import { assertFailedJobId, failedJobReason } from '@getstrata/core/queue/failedJobService';
import type { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import type { QueueQuarantine } from '@getstrata/core/queue/queueQuarantine';
import type { QueueWorkerConnectionMetrics } from '@getstrata/core/queue/queueWorkerTransport';
import type { FailedJobRecord } from '@getstrata/core/queue/types';
import { type EnvRecord, isProductionEnv } from '@getstrata/core/runtime/appEnv';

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

const SHOW_REASON = '--show-reason';

const localReasonRequired = 'queue:failed --show-reason requires APP_ENV=local.';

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
			: '[custom]';

	const name = displayLine(job.job_name) || '[unnamed]';

	console.log(`#${job.id} ${name} failed at ${job.failed_at.toISOString()} [${id}] ${reason}`);
}

async function queueFailedCommand(
	boot: QueueFailedBoot,
	args: readonly string[] = [],
	environment: Readonly<EnvRecord> = {},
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

		if (environment.APP_ENV?.trim().toLowerCase() !== 'local' || isProductionEnv(environment)) {
			throw new Error(localReasonRequired);
		}

		await withQueueApplication(boot, async ({ config, queueServices }) => {
			if (config?.environment?.toLowerCase() !== 'local' || config.production !== false) {
				throw new Error(localReasonRequired);
			}

			const job = await queueServices.findFailure(id);

			const reason = failedJobReason(job.exception);

			const prefix = `${reason}\n`;

			const text = job.exception.startsWith(prefix)
				? job.exception.slice(prefix.length)
				: job.exception;

			printFailedJob(job, reason);
			console.log(displayLine(text) || 'No exception message recorded.');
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
		async ({ queueServices, queueCapabilities: { failedJobs }, registry }) => {
			// Checked before the row is read, so a refused retry leaves it untouched.
			if (!failedJobs) {
				throw new Error(
					`queue:retry cannot replay failed job #${jobId}: the configured queue does not replay failed jobs. Bind its replayer to CORE_FAILED_JOB_REPLAYER_TOKEN, or use the framework queue (QUEUE_DRIVER=sync or redis).`,
				);
			}

			let retained = false;

			await queueServices.retry(jobId, async (failedJob) => {
				await assertNotQuarantined(failedJob, quarantine);

				const job = registry.create(failedJob.job_name);

				if (!job) {
					throw new Error(`Unknown job "${failedJob.job_name}".`);
				}

				registry.track(failedJob.job_name, job);

				const succeeded = await failedJobs.retryFailedJob(job, failedJob);

				retained = !succeeded;

				return succeeded;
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
	environment: Readonly<EnvRecord> = {},
): {
	queueFailedCommand: StrataCommand;
	queueRetryCommand: StrataCommand;
	queueFlushFailedCommand: StrataCommand;
} {
	return {
		queueFailedCommand: (...args) => queueFailedCommand(boot, args, environment),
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
