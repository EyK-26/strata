import { setTimeout as delay } from 'node:timers/promises';

import { copyApplicationConfig } from '../config/configSnapshot';
import type { ExecutionContext } from '../contracts/application';
import { appLogger } from '../logging/logger';
import { describeThrownValue, failureDiagnostics } from '../logging/transportErrorCodes';
import { createAsyncContextStore } from '../runtime/asyncContextStore';
import { validTraceparent } from '../tracing/traceContext';

import { type FailureStage, jobFailureReasons } from './failedJobService';
import type { Job, JobContext } from './index';
import type { JobAttemptContext } from './job';
import { runJobHandler } from './jobMiddleware';
import type { JobRegistry } from './jobRegistry';
import { QueueJobTenantError } from './jobTenantError';
import {
	DEFAULT_QUEUE_RETRY_POLICY,
	MAX_STREAM_RETRY_DELAY_MS,
	type QueueRetryPolicy,
	snapshotQueueRetryPolicy,
} from './queueConfig';
import { QueueHandoffError } from './queueHandoff';
import { snapshotQueuePayload } from './queuePayload';
import type { QueueQuarantineReason } from './queueQuarantine';
import type { QueueServices } from './queueServices';

interface QueueJobEnvelope {
	name: string;
	traceparent?: string;
	handoff?: string;
	payload: Record<string, unknown>;
	/** Attempts already made: 0 when the job is dispatched. */
	attempts: number;
	/** The logical job id, kept across retries and replays. */
	jobId: string;
	deadlineAtMs?: number;
	cancellable?: boolean;
}

/** What identity checks read from an envelope; the job id and attempt come from the attempt. */
type QueueJobIdentityFields = Pick<QueueJobEnvelope, 'name' | 'payload' | 'handoff'>;

/**
 * An envelope as a dispatcher builds it: the job's typed payload object, not yet checked to be
 * a plain JSON record. Snapshotting or a Redis round trip turns it into a QueueJobEnvelope.
 */
type OutgoingQueueJobEnvelope = Omit<QueueJobEnvelope, 'payload'> & { readonly payload: object };

/** Capture the exact data that admission authenticates, before any asynchronous resource acquisition. */
function snapshotQueueJobEnvelope(input: OutgoingQueueJobEnvelope): QueueJobEnvelope {
	if (
		!input ||
		typeof input !== 'object' ||
		Array.isArray(input) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(input))
	) {
		throw new TypeError('Queue envelope must be plain data.');
	}

	// A subset of input's own fields; the payload record is checked after the copy below.
	const data: Partial<OutgoingQueueJobEnvelope> = {};

	for (const key of Reflect.ownKeys(input)) {
		if (
			typeof key !== 'string' ||
			![
				'name',
				'payload',
				'attempts',
				'jobId',
				'deadlineAtMs',
				'cancellable',
				'handoff',
				'traceparent',
			].includes(key)
		) {
			throw new TypeError('Unknown queue envelope field.');
		}

		const descriptor = Object.getOwnPropertyDescriptor(input, key);

		if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
			throw new TypeError('Queue envelope must contain own data fields.');
		}

		if (
			descriptor.value !== undefined &&
			(key !== 'traceparent' || validTraceparent(descriptor.value))
		) {
			Object.defineProperty(data, key, {
				// The payload gets the producers' check, so every driver reports it the same way.
				value: key === 'payload' ? snapshotQueuePayload(descriptor.value) : descriptor.value,
				enumerable: true,
			});
		}
	}

	const captured = copyApplicationConfig(data);

	if (!isCompleteEnvelope(captured)) {
		throw new TypeError(
			'Queue envelope requires a job name, a job id, an attempt count and a payload record.',
		);
	}

	return captured;
}

function isCompleteEnvelope<
	Envelope extends {
		readonly name?: unknown;
		readonly payload?: unknown;
		readonly jobId?: unknown;
		readonly attempts?: unknown;
	},
>(
	envelope: Envelope,
): envelope is Envelope & {
	readonly name: string;
	readonly payload: Readonly<Record<string, unknown>>;
	readonly jobId: string;
	readonly attempts: number;
} {
	return (
		typeof envelope.name === 'string' &&
		envelope.name.trim() !== '' &&
		isJobId(envelope.jobId) &&
		isAttemptCount(envelope.attempts) &&
		!!envelope.payload &&
		typeof envelope.payload === 'object' &&
		!Array.isArray(envelope.payload)
	);
}

function isJobId(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0;
}

function isAttemptCount(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** A decoded JSON object (not an array or null): string keys to arbitrary JSON values. */
function isPayloadRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads a stored message as a queue envelope, or null when it is not one. A well-formed
 * envelope naming a job this worker does not know is still an envelope: running it records a
 * failed job under that name, which `queue:retry` can run once the job is deployed.
 */
function parseQueueJobEnvelope(rawPayload: string): QueueJobEnvelope | null {
	let parsed: unknown;

	try {
		parsed = JSON.parse(rawPayload);
	} catch {
		appLogger.warn('[QueueWorker] Ignoring malformed queue payload');

		return null;
	}

	if (!parsed || typeof parsed !== 'object') {
		appLogger.warn('[QueueWorker] Ignoring non-object queue payload');

		return null;
	}

	if (
		Object.keys(parsed).some(
			(key) =>
				![
					'name',
					'payload',
					'attempts',
					'jobId',
					'deadlineAtMs',
					'cancellable',
					'handoff',
					'traceparent',
				].includes(key),
		)
	) {
		return null;
	}

	const traceparent = 'traceparent' in parsed ? parsed.traceparent : undefined;

	const handoff = 'handoff' in parsed ? parsed.handoff : undefined;

	if (
		handoff !== undefined &&
		(typeof handoff !== 'string' || !handoff.length || handoff.length > 32768)
	) {
		return null;
	}

	const name = 'name' in parsed ? parsed.name : undefined;

	if (typeof name !== 'string' || name.trim().length === 0) {
		appLogger.warn('[QueueWorker] Ignoring queue payload without job name');

		return null;
	}

	const payload = 'payload' in parsed ? parsed.payload : undefined;

	if (!isPayloadRecord(payload)) {
		appLogger.warn('[QueueWorker] Ignoring queue payload without a payload object');

		return null;
	}

	// Every producer writes the logical job id and the attempt count.
	const jobId = 'jobId' in parsed ? parsed.jobId : undefined;

	const attempts = 'attempts' in parsed ? parsed.attempts : undefined;

	if (!isJobId(jobId) || !isAttemptCount(attempts)) {
		return null;
	}

	const deadlineAtMs = 'deadlineAtMs' in parsed ? parsed.deadlineAtMs : undefined;

	if (
		deadlineAtMs !== undefined &&
		(typeof deadlineAtMs !== 'number' || !Number.isSafeInteger(deadlineAtMs) || deadlineAtMs <= 0)
	) {
		return null;
	}

	const cancellable = 'cancellable' in parsed ? parsed.cancellable : undefined;

	if (cancellable !== undefined && typeof cancellable !== 'boolean') {
		return null;
	}

	return {
		...(validTraceparent(traceparent) ? { traceparent } : {}),
		...(cancellable ? { cancellable: true } : {}),
		...(deadlineAtMs === undefined ? {} : { deadlineAtMs }),
		...(handoff === undefined ? {} : { handoff }),
		jobId,
		name,
		payload,
		attempts,
	};
}

/**
 * A worker's first decision about a stored message, the same on every transport: run it, or
 * quarantine it because it is not a queue envelope.
 */
function admitQueueMessage(
	rawPayload: string,
):
	| { readonly envelope: QueueJobEnvelope }
	| { readonly quarantine: Extract<QueueQuarantineReason, 'QUEUE_ENVELOPE_INVALID'> } {
	try {
		const envelope = parseQueueJobEnvelope(rawPayload);

		return envelope
			? { envelope: { ...snapshotQueueJobEnvelope(envelope) } }
			: { quarantine: 'QUEUE_ENVELOPE_INVALID' };
	} catch {
		return { quarantine: 'QUEUE_ENVELOPE_INVALID' };
	}
}

const jobExecution = createAsyncContextStore<true>('@getstrata/jobExecution');

/** A job that runs inline inside a request still is a job, not the request. */
export function insideQueueJob(): boolean {
	return jobExecution.getStore() === true;
}

/**
 * Run one attempt. A job with `tenantScope = 'database'` runs inside its verified tenant's
 * database scope and sees only `tenantDatabase`, never the unscoped `database`.
 */
function handleAttempt(
	job: Job,
	envelope: QueueJobEnvelope,
	context: JobContext,
	execution: ExecutionContext | undefined,
): Promise<void> {
	if (job.tenantScope !== 'database') {
		return runJobHandler(job, envelope.name, envelope.payload, context, (scope) =>
			job.handle(envelope.payload, scope, execution),
		);
	}

	const { withTenantDatabase, tenant, ...rest } = context;

	if (!tenant) {
		throw new Error(
			`Job "${envelope.name}" runs in its tenant's database scope but was dispatched without a tenant.`,
		);
	}

	if (!withTenantDatabase) {
		throw new Error(
			`Job "${envelope.name}" runs in its tenant's database scope and needs an application queue.`,
		);
	}

	return runJobHandler(job, envelope.name, envelope.payload, context, ({ signal }) =>
		withTenantDatabase(async (tenantDatabase) => {
			signal.throwIfAborted();
			await job.handle(envelope.payload, { ...rest, tenant, tenantDatabase, signal }, execution);
			signal.throwIfAborted();
		}),
	);
}

async function runQueueJob(
	envelope: QueueJobEnvelope,
	failedJobs: Pick<QueueServices, 'recordFailure' | 'runAttempt'>,
	registry: JobRegistry,
	options: {
		retryPolicy?: QueueRetryPolicy;
		/** Inline dispatch keeps request resources alive, without sleeping between attempts. */
		inline?: boolean;
		onFailureRecorded?: () => void;
		/** Admission rejection is reported before entering factory or handler code. */
		onAdmissionRejected?: (reason: QueueQuarantineReason) => void;
		/** Durable workers record constructor failures before acknowledging their reservation. */
		recordFactoryFailure?: boolean;
		context?: JobAttemptContext;
		deferRetry?: (envelope: QueueJobEnvelope, delayMs: number) => Promise<void>;
		/** A source of samples in [0, 1), injectable for deterministic testing. */
		random?: () => number;
	} = {},
): Promise<void> {
	envelope = snapshotQueueJobEnvelope(envelope);
	const retryPolicy = snapshotQueueRetryPolicy(options.retryPolicy ?? DEFAULT_QUEUE_RETRY_POLICY);

	options.context?.signal.throwIfAborted();

	const startedAt = performance.now();

	const attempts = envelope.attempts;

	const context = options.context ?? {
		jobId: envelope.jobId,
		signal: new AbortController().signal,
	};

	let job: Job | undefined;

	let unknownJob = false;

	let attemptStarted = false;

	let handlerFailed = false;

	let handlerError: unknown;

	try {
		// An unknown job still goes through admission first: its identity is verified (an
		// invalid handoff is quarantined, never recorded) and its tenant resolved.
		await failedJobs.runAttempt(
			envelope,
			{ ...context, attempt: attempts + 1 },
			async (scoped, execution) => {
				scoped.signal.throwIfAborted();
				attemptStarted = true;
				job = registry.create(envelope.name);

				if (!job) {
					unknownJob = true;
					throw new Error(`Unknown job "${envelope.name}".`);
				}

				try {
					const handled = job;

					await jobExecution.run(true, () =>
						handleAttempt(handled, envelope, { ...scoped, services: registry.services }, execution),
					);
				} catch (error) {
					handlerFailed = true;
					handlerError = error;
					throw error;
				}
			},
		);
		appLogger.debug('Queue job completed', {
			jobName: envelope.name,
			jobId: context.jobId,
			attempt: attempts + 1,
			durationMs: performance.now() - startedAt,
		});
	} catch (error) {
		options.context?.signal.throwIfAborted();

		if (!attemptStarted && error instanceof QueueHandoffError) {
			options.onAdmissionRejected?.('QUEUE_HANDOFF_INVALID');
			throw error;
		}

		const tenantFailure =
			!attemptStarted && error instanceof QueueJobTenantError ? error : undefined;

		const factoryFailure = attemptStarted && !job && !unknownJob;

		// Other admission failures (an invalid handoff, an execution that cannot start) have no
		// attempt to retry or record. A tenant that cannot be established is a failed attempt of
		// a job that was never constructed, so it follows the queue's retry policy instead. A job
		// this worker does not know is recorded at once under its own name, so `queue:retry` can
		// run it after that job is deployed.
		if (
			!job &&
			!tenantFailure &&
			!unknownJob &&
			!(factoryFailure && options.recordFactoryFailure)
		) {
			throw error;
		}

		// Execution teardown/commit failures must remain visible to inline callers.
		if (options.inline && job && (!handlerFailed || error !== handlerError)) {
			throw error;
		}

		const nextAttempt = attempts + 1;

		const maxAttempts = job
			? (job.maxAttempts ?? retryPolicy.maxAttempts)
			: unknownJob || factoryFailure || tenantFailure?.permanent
				? nextAttempt
				: retryPolicy.maxAttempts;

		const stage: FailureStage = tenantFailure
			? 'tenant'
			: unknownJob
				? 'unregistered'
				: factoryFailure
					? 'factory'
					: handlerFailed
						? 'handler'
						: 'execution';

		const attempt = {
			jobName: envelope.name,
			jobId: context.jobId,
			attempt: nextAttempt,
			reason: jobFailureReasons[stage],
		};

		if (nextAttempt < maxAttempts) {
			const backoffMs = (job?.backoffMs ?? retryPolicy.backoffMs) * nextAttempt;

			const jitter =
				Number.isSafeInteger(backoffMs) && backoffMs > 0 && backoffMs <= MAX_STREAM_RETRY_DELAY_MS;

			const delayMs =
				options.inline && !options.deferRetry
					? 0
					: jitter
						? Math.max(1, Math.floor(backoffMs * (0.75 + 0.25 * (options.random ?? Math.random)())))
						: backoffMs;

			appLogger.info('Queue job attempt failed', {
				...attempt,
				nextDelayMs: delayMs,
				...failureDiagnostics(error),
			});

			if (options.deferRetry) {
				await options.deferRetry(
					{ ...envelope, jobId: context.jobId, attempts: nextAttempt },
					delayMs,
				);

				return;
			}

			if (!options.inline) {
				await delay(delayMs, undefined, { signal: options.context?.signal });
			}

			await runQueueJob(
				{
					...envelope,
					attempts: nextAttempt,
				},
				failedJobs,
				registry,
				{ ...options, context, retryPolicy },
			);

			return;
		}

		let record: Awaited<ReturnType<typeof failedJobs.recordFailure>> | undefined;

		try {
			record = await failedJobs.recordFailure({
				jobName: envelope.name,
				...(envelope.handoff === undefined ? {} : { handoff: envelope.handoff }),
				jobId: context.jobId,
				payload: envelope.payload,
				exception: attempt.reason + '\n' + describeThrownValue(error),
			});
		} finally {
			// One line, stored or not. The row's id leads an operator to the stored reason.
			appLogger.error('Queue job failed', {
				...attempt,
				nextDelayMs: null,
				...(record ? { failedJobId: record.id } : {}),
				...failureDiagnostics(error),
			});
		}

		options.onFailureRecorded?.();
		throw error;
	}
}

export type { QueueJobEnvelope, QueueJobIdentityFields };
export { admitQueueMessage, parseQueueJobEnvelope, runQueueJob, snapshotQueueJobEnvelope };
