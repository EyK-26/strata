import { AsyncLocalStorage } from 'node:async_hooks';

import type { ExecutionContext } from '../contracts/application';
import { appLogger } from '../logging/logger';
import { describeThrownValue, failureDiagnostics } from '../logging/transportErrorCodes';

import { type FailureStage, jobFailureReasons } from './failedJobService';
import type { Job, JobContext } from './index';
import { type QueueJobEnvelope, snapshotQueueJobEnvelope } from './jobEnvelope';
import { readJobLimits } from './jobLimits';
import { runJobHandler } from './jobMiddleware';
import type { JobRegistry } from './jobRegistry';
import { runWithinTimeLimit } from './jobTimeLimit';
import { QueueJobWorkspaceError } from './jobWorkspaceError';
import type { QueueRetryPolicy } from './queueConfig';
import { QueueHandoffError } from './queueHandoff';
import type { QueueQuarantineReason } from './queueQuarantine';
import type { QueueServices } from './queueServices';

const jobExecution = new AsyncLocalStorage<true>();

/** A job that runs inline inside a request still is a job, not the request. */
export function insideQueueJob(): boolean {
	return jobExecution.getStore() === true;
}

/**
 * Run one attempt. A job with `workspaceScope = 'database'` runs inside its verified workspace's
 * database scope and sees only `workspaceDatabase`, never the unscoped `database`.
 */
function handleAttempt(
	job: Job,
	envelope: QueueJobEnvelope,
	context: JobContext,
	execution: ExecutionContext | undefined,
): Promise<void> {
	if (job.workspaceScope !== 'database') {
		return runJobHandler(job, envelope.name, envelope.payload, context, (scope) =>
			job.handle(envelope.payload, scope, execution),
		);
	}

	const { withWorkspaceDatabase, workspace, ...rest } = context;

	if (!workspace) {
		throw new Error(
			`Job "${envelope.name}" runs in its workspace's database scope but was dispatched without a workspace.`,
		);
	}

	if (!withWorkspaceDatabase) {
		throw new Error(
			`Job "${envelope.name}" runs in its workspace's database scope and needs an application queue.`,
		);
	}

	return runJobHandler(job, envelope.name, envelope.payload, context, ({ signal }) =>
		withWorkspaceDatabase(async (workspaceDatabase) => {
			signal.throwIfAborted();
			await job.handle(
				envelope.payload,
				{ ...rest, workspace, workspaceDatabase, signal },
				execution,
			);
			signal.throwIfAborted();
		}),
	);
}

/** A failed attempt, with what `recordQueueFailure` stores about the job. */
interface QueueJobFailure {
	readonly stage: FailureStage;
	readonly error: unknown;
	readonly envelope: QueueJobEnvelope;
}

/** What one attempt came to. A transport settles the job's message from this alone. */
type QueueAttemptOutcome =
	| { readonly kind: 'completed' }
	/** Not admitted: the message must not run, be retried or be recorded as a failed job. */
	| {
			readonly kind: 'refused';
			readonly quarantine: QueueQuarantineReason;
			readonly error: unknown;
	  }
	/** The attempt failed; `envelope` is the next one, due after `delayMs`. */
	| { readonly kind: 'retry'; readonly envelope: QueueJobEnvelope; readonly delayMs: number }
	/** The last attempt failed; `recordQueueFailure` stores it. */
	| { readonly kind: 'failed'; readonly failure: QueueJobFailure };

interface QueueAttemptOptions {
	readonly retryPolicy: QueueRetryPolicy;
	/** Aborts once the job is no longer the caller's to settle. */
	readonly signal?: AbortSignal;
	/**
	 * The attempt before this one started, and its worker never settled it. When it was the last
	 * the job may have, the job fails without running again.
	 */
	readonly interrupted?: boolean;
	/** Called once the attempt has started: from here on it counts, whatever becomes of it. */
	readonly onStart?: () => void;
	/**
	 * The dispatcher waits for the job: a retry is due at once, and an execution that fails
	 * around a handler that did not, on its commit for example, throws to the dispatcher.
	 */
	readonly inline?: boolean;
	/** A source of samples in [0, 1), injectable for deterministic testing. */
	readonly random?: () => number;
	/** When the log names an attempt that still runs and whose job has no time limit. */
	readonly longRunningMs?: number;
}

/** Spreads the wait, so that jobs that failed together do not all come back together. */
function spreadDelay(delayMs: number, random: () => number): number {
	return delayMs > 0 ? Math.max(1, Math.floor(delayMs * (0.75 + 0.25 * random()))) : 0;
}

/** The fields every log line about an attempt has. */
function attemptFields(envelope: QueueJobEnvelope) {
	return {
		jobName: envelope.name,
		jobId: envelope.jobId,
		attempt: envelope.attempts + 1,
	};
}

/**
 * Runs one attempt of a job and says what it came to. It settles nothing: that is the caller's.
 * Throws only when there was no attempt, because its execution could not start, and when
 * `signal` aborted, because the job is then no longer the caller's to settle.
 */
async function runQueueAttempt(
	input: QueueJobEnvelope,
	services: Pick<QueueServices, 'runAttempt'>,
	registry: JobRegistry,
	options: QueueAttemptOptions,
): Promise<QueueAttemptOutcome> {
	const envelope = snapshotQueueJobEnvelope(input);

	const { retryPolicy, signal = new AbortController().signal } = options;

	const attempted = attemptFields(envelope);

	const { attempt } = attempted;

	const timeLimit = new AbortController();

	const startedAt = performance.now();

	/**
	 * The retries of this job. One that this worker does not know or cannot construct has none and
	 * is recorded at once, so that `queue:retry` can run it after a deployment.
	 */
	let retries: QueueRetryPolicy | undefined;

	/** How far the attempt came; unset until its execution has started. */
	let stage: FailureStage | undefined;

	let handlerFailure: { readonly error: unknown } | undefined;

	signal.throwIfAborted();
	try {
		// An unknown job still goes through admission first: its identity is verified (an
		// invalid handoff is quarantined, never recorded) and its workspace resolved.
		await services.runAttempt(
			envelope,
			{
				jobId: envelope.jobId,
				signal: AbortSignal.any([signal, timeLimit.signal]),
				attempt,
			},
			async (scoped, execution) => {
				scoped.signal.throwIfAborted();
				stage = 'factory';
				options.onStart?.();
				const job = registry.create(envelope.name);

				if (!job) {
					stage = 'unregistered';
					throw new Error(`Unknown job "${envelope.name}".`);
				}

				// Read before the handler runs: once it has, nothing may stand between its failure
				// and the outcome.
				const {
					maxAttempts = retryPolicy.maxAttempts,
					backoffMs = retryPolicy.backoffMs,
					timeoutMs,
				} = readJobLimits(job);

				retries = { maxAttempts, backoffMs };

				if (options.interrupted && attempt > maxAttempts) {
					stage = 'interrupted';
					throw new Error(
						`The worker of attempt ${maxAttempts} of ${maxAttempts} ended, or lost its storage, before it could say what came of it.`,
					);
				}

				stage = 'execution';
				const context = { ...scoped, services: registry.services };

				try {
					await runWithinTimeLimit(timeoutMs, attempted, timeLimit, options.longRunningMs, () =>
						jobExecution.run(true, () => handleAttempt(job, envelope, context, execution)),
					);
				} catch (error) {
					handlerFailure = { error };
					throw error;
				}
			},
		);
	} catch (error) {
		signal.throwIfAborted();

		if (stage === undefined) {
			if (error instanceof QueueHandoffError) {
				return { kind: 'refused', quarantine: 'QUEUE_HANDOFF_INVALID', error };
			}

			if (!(error instanceof QueueJobWorkspaceError)) {
				throw error;
			}

			// The job was never constructed: the queue's own policy applies.
			stage = 'workspace';
			retries = error.permanent ? undefined : retryPolicy;
		} else if (handlerFailure?.error === error) {
			stage = 'handler';
		}

		if (options.inline && stage === 'execution') {
			throw error;
		}

		if (retries && attempt < retries.maxAttempts) {
			const delayMs = options.inline
				? 0
				: spreadDelay(retries.backoffMs * attempt, options.random ?? Math.random);

			appLogger.info('Queue job attempt failed', {
				...attempted,
				reason: jobFailureReasons[stage],
				nextDelayMs: delayMs,
				...failureDiagnostics(error),
			});

			return { kind: 'retry', envelope: { ...envelope, attempts: attempt }, delayMs };
		}

		// This delivery did not run an interrupted job: what failed is the last attempt it had.
		const attempts =
			stage === 'interrupted' && retries ? retries.maxAttempts - 1 : envelope.attempts;

		return { kind: 'failed', failure: { stage, error, envelope: { ...envelope, attempts } } };
	}

	appLogger.debug('Queue job completed', {
		...attempted,
		durationMs: performance.now() - startedAt,
	});

	return { kind: 'completed' };
}

/** Stores a job whose attempts are used up. Throws when it could not be stored. */
async function recordQueueFailure(
	{ stage, error, envelope }: QueueJobFailure,
	record: QueueServices['recordFailure'],
): Promise<void> {
	const reason = jobFailureReasons[stage];

	let stored: Awaited<ReturnType<typeof record>> | undefined;

	try {
		stored = await record({
			jobName: envelope.name,
			...(envelope.handoff === undefined ? {} : { handoff: envelope.handoff }),
			jobId: envelope.jobId,
			payload: envelope.payload,
			exception: `${reason}\n${describeThrownValue(error)}`,
		});
	} finally {
		// One line, stored or not. The row's id leads an operator to the stored reason.
		appLogger.error('Queue job failed', {
			...attemptFields(envelope),
			reason,
			nextDelayMs: null,
			...(stored ? { failedJobId: stored.id } : {}),
			...failureDiagnostics(error),
		});
	}
}

export type { QueueAttemptOutcome, QueueJobFailure };
export { attemptFields, recordQueueFailure, runQueueAttempt };
