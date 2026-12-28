import type {
	ExecutionContext,
	ExecutionEnvelope,
	ExecutionOptions,
} from '../contracts/application';
import type { DatabaseSession } from '../database/session';
import { withoutRequestLanguage } from '../language/language';
import { describeThrownValue } from '../logging/transportErrorCodes';
import { normalizeExecutionEnvelope } from '../runtime/executionContext';
import type { WorkspaceResolver } from '../workspace/requestWorkspace';
import {
	runWithWorkspace,
	snapshotWorkspaceContext,
	type WorkspaceContext,
	workspaceContext,
} from '../workspace/workspaceContext';
import { runWithWorkspaceDatabase } from '../workspace/workspaceDatabaseScope';

import type FailedJobService from './failedJobService';
import { FailedJobService as LiveFailedJobService } from './failedJobService';
import type { JobAttemptContext } from './job';
import type { QueueJobIdentityFields } from './jobEnvelope';
import { QueueJobWorkspaceError } from './jobWorkspaceError';
import { type QueueHandoff, QueueHandoffError, type QueueIdentity } from './queueHandoff';
import type { QueueQuarantineReason } from './queueQuarantine';
import type { FailedJobId } from './types';

/** Explicit application runner; never retains an execution's database session. */
type QueueInvocation = <T>(
	envelope: ExecutionEnvelope,
	work: (
		ports: {
			readonly database: DatabaseSession;
			readonly policy?: import('../contracts/persistence').ScopedPolicy;
		},
		execution?: ExecutionContext,
	) => T | Promise<T>,
	options?: ExecutionOptions,
) => Promise<T>;

type RecoveryId = Parameters<FailedJobService['recordRetryFailure']>[0];

type FailureInput = Parameters<FailedJobService['recordFailure']>[0];

type QueueAttemptAdmission =
	{ readonly accepted: true } | { readonly quarantine: QueueQuarantineReason };

interface QueueServices extends Pick<
	FailedJobService,
	| 'recordFailure'
	| 'recordRetryFailure'
	| 'listRecent'
	| 'newestId'
	| 'idsAfter'
	| 'findFailure'
	| 'retry'
	| 'delete'
	| 'flush'
> {
	assertStorageReady(): Promise<void>;
	countForMetrics(): Promise<number>;
	/** Verify identity and execution shape without opening an execution or resolving a workspace. */
	admit(job: QueueJobIdentityFields, context: JobAttemptContext): QueueAttemptAdmission;
	runAttempt(
		envelope: QueueJobIdentityFields,
		context: JobAttemptContext,
		work: (context: JobAttemptContext, execution?: ExecutionContext) => Promise<void>,
	): Promise<void>;
}

interface QueueInvocationConfig {
	/** Failure storage may use a separate session. Workspace jobs only receive scoped transaction access. */
	readonly invokeRecovery?: QueueInvocation;
	readonly jobContext?: Readonly<Pick<JobAttemptContext, 'cache'>>;
	readonly invoke: QueueInvocation;
	/** Required for jobs whose verified envelope names a workspace; they fail closed without it. */
	readonly resolveWorkspace?: WorkspaceResolver;
	readonly attemptEnvelope: (
		job: QueueJobIdentityFields,
		context: JobAttemptContext,
	) => ExecutionEnvelope;
	readonly recoveryEnvelope: (failure?: FailureInput) => ExecutionEnvelope;
	readonly validateReplay?: (record: import('./types').FailedJobRecord) => void;
}

/**
 * A job's envelope names its workspace by id only. The workspace is resolved from the application's
 * workspace source before the attempt runs, so the job sees current workspace data, and a job for a
 * workspace that no longer exists fails instead of running with partial identity.
 */
async function resolveJobWorkspace(
	workspace: ExecutionEnvelope['workspace'],
	resolve: WorkspaceResolver | undefined,
): Promise<WorkspaceContext | undefined> {
	if (workspace === undefined) {
		return undefined;
	}

	if (!resolve) {
		throw new QueueJobWorkspaceError(
			'Queue jobs with a workspace require a workspace resolver.',
			true,
		);
	}

	let resolved: WorkspaceContext | null;

	try {
		resolved = await resolve(workspace.id);
	} catch (error) {
		throw new QueueJobWorkspaceError(
			`Queue job workspace lookup failed: ${describeThrownValue(error, 'message')}`,
			false,
			{
				cause: error,
			},
		);
	}

	let snapshot: WorkspaceContext | null;

	// Copying the answer reads its accessors and clones its metadata, either of which can
	// throw. An answer that cannot be copied is unusable output, not a failed lookup, so it
	// fails permanently like any other invalid answer.
	try {
		snapshot = snapshotWorkspaceContext(resolved);
	} catch (error) {
		throw new QueueJobWorkspaceError(
			`Queue job workspace is unusable: ${describeThrownValue(error, 'message')}`,
			true,
			{
				cause: error,
			},
		);
	}

	if (!snapshot || snapshot.id !== workspace.id) {
		throw new QueueJobWorkspaceError('Queue job workspace could not be resolved.', true);
	}

	return snapshot;
}

/**
 * Jobs carrying a verified workspace run inside that workspace's context, as HTTP requests and
 * outbox listeners do, so workspace-aware services (cache partitions, throttles) see it. A job
 * that runs inside a request does not speak the request's language.
 */
function runInJobWorkspace<T>(
	workspace: WorkspaceContext | undefined,
	work: (workspace: WorkspaceContext | undefined) => Promise<T>,
): Promise<T> {
	return withoutRequestLanguage(() =>
		workspace === undefined
			? workspaceContext.exit(() => work(undefined))
			: Promise.resolve(runWithWorkspace(workspace, () => work(workspace))),
	);
}

function createFailedJobService(database: DatabaseSession): FailedJobService {
	return new LiveFailedJobService(database);
}

function createQueueServices(config: QueueInvocationConfig): QueueServices {
	const { invoke, attemptEnvelope, recoveryEnvelope, validateReplay, resolveWorkspace } = config;

	const jobContext = Object.freeze({ ...config.jobContext });

	const invokeRecovery = config.invokeRecovery ?? invoke;

	const operate = <T>(work: (service: FailedJobService) => Promise<T>, failure?: FailureInput) =>
		invokeRecovery(recoveryEnvelope(failure), ({ database }) =>
			work(createFailedJobService(database)),
		);

	const probeStorage = async (database: DatabaseSession) => {
		try {
			await database.execute({ text: 'SELECT delivery_key FROM failed_job LIMIT 0', params: [] });
		} catch (cause) {
			throw new Error(
				'Failed-job storage is unavailable. Check the recovery database connection and permissions, and migrate the failed_job table.',
				{ cause },
			);
		}
	};

	return Object.freeze({
		assertStorageReady: () =>
			invokeRecovery(recoveryEnvelope(), ({ database }) => probeStorage(database)),
		countForMetrics: () =>
			invokeRecovery(recoveryEnvelope(), async ({ database }) => {
				const [row] = await database.execute<{ count: number }>({
					text: 'SELECT count(*)::int AS count FROM (SELECT id FROM failed_job LIMIT 1000) AS sample',
					params: [],
				});

				return row?.count ?? 0;
			}),
		recordFailure: (input: FailureInput) =>
			operate((service) => service.recordFailure(input), input),
		recordRetryFailure: (id: RecoveryId, input: FailureInput) =>
			operate((service) => service.recordRetryFailure(id, input), input),
		listRecent: (limit?: number) =>
			invokeRecovery(recoveryEnvelope(), async ({ database }) => {
				await probeStorage(database);

				return createFailedJobService(database).listRecent(limit);
			}),
		newestId: () => operate((service) => service.newestId()),
		idsAfter: (after: FailedJobId, through: FailedJobId) =>
			operate((service) => service.idsAfter(after, through)),
		findFailure: (id: FailedJobId) => operate((service) => service.findFailure(id)),
		retry: (id: FailedJobId, enqueue: Parameters<FailedJobService['retry']>[1]) =>
			operate((service) =>
				service.retry(id, (record) => {
					validateReplay?.(record);

					return enqueue(record);
				}),
			),
		delete: (id: FailedJobId) => operate((service) => service.delete(id)),
		flush: () => operate((service) => service.flush()),
		admit: (job: QueueJobIdentityFields, context: JobAttemptContext): QueueAttemptAdmission => {
			let execution: ExecutionEnvelope;

			try {
				execution = attemptEnvelope(job, context);
			} catch (error) {
				if (error instanceof QueueHandoffError) {
					return { quarantine: 'QUEUE_HANDOFF_INVALID' };
				}

				throw error;
			}

			try {
				normalizeExecutionEnvelope(execution);

				return { accepted: true };
			} catch {
				return { quarantine: 'QUEUE_ENVELOPE_INVALID' };
			}
		},
		runAttempt: (
			job: QueueJobIdentityFields,
			context: JobAttemptContext,
			work: (context: JobAttemptContext, execution?: ExecutionContext) => Promise<void>,
		) => {
			const envelope = attemptEnvelope(job, context);

			return resolveJobWorkspace(envelope.workspace, resolveWorkspace).then((resolved) =>
				invoke(
					envelope,
					({ database, policy }, execution) =>
						runInJobWorkspace(resolved, (workspace) => {
							const attempt = {
								jobId: context.jobId,
								attempt: context.attempt,
								// The worker owns lease loss, time limits and terminal retry decisions.
								// The service scope can drain before the worker settles the reservation.
								signal: context.signal,
								cache: jobContext.cache,
								actor: envelope.actor,
								workspace,
							};

							if (!workspace) {
								return work({ ...attempt, database, policy }, execution);
							}

							if (!policy) {
								return work(attempt, execution);
							}

							return work(
								{
									...attempt,
									policy,
									withWorkspaceDatabase: (callback) =>
										runWithWorkspaceDatabase(database, policy, workspace, callback),
								},
								execution,
							);
						}),
					{ drainOnStop: true },
				),
			);
		},
	});
}

export interface SystemQueueServicesOptions {
	/** Failure storage may use a separate session. Workspace jobs only receive scoped transaction access. */
	readonly invokeRecovery?: QueueInvocation;
	readonly jobContext?: Readonly<Pick<JobAttemptContext, 'cache'>>;
	/** Verifies signed identity handoffs; without one, only unsigned system work runs. */
	readonly handoff?: QueueHandoff;
	/** Unsigned jobs admitted when a handoff verifier is configured. */
	readonly systemJobs?: readonly string[];
	/** Resolves the workspace named by a verified handoff. */
	readonly resolveWorkspace?: WorkspaceResolver;
}

/** With a verifier, unsigned work is admitted only for the explicit copied system-job allowlist. */
function createSystemQueueServices(
	invoke: QueueInvocation,
	options: SystemQueueServicesOptions = {},
): QueueServices {
	const { jobContext = {}, handoff, systemJobs = [], resolveWorkspace } = options;

	if (
		!Array.isArray(systemJobs) ||
		systemJobs.some((name) => typeof name !== 'string' || !name.length)
	) {
		throw new TypeError('System job admission requires explicit job names.');
	}

	const allowedSystemJobs = new Set(systemJobs);

	const establishIdentity = (job: QueueJobIdentityFields): QueueIdentity => {
		if (job.handoff === undefined) {
			if (handoff && !allowedSystemJobs.has(job.name)) {
				throw new QueueHandoffError();
			}

			return { actor: { kind: 'system', policy: 'queue.job' } };
		}

		if (!handoff) {
			throw new QueueHandoffError();
		}

		return handoff.verify(job);
	};

	return createQueueServices({
		invoke,
		invokeRecovery: options.invokeRecovery,
		jobContext,
		...(resolveWorkspace ? { resolveWorkspace } : {}),
		validateReplay: (record) => {
			establishIdentity({
				name: record.job_name,
				payload: record.payload,
				...(record.handoff == null ? {} : { handoff: record.handoff }),
			});
		},
		attemptEnvelope: (job, context) => {
			const identity = establishIdentity(job);

			return {
				kind: 'job',
				externalId: context.jobId,
				signal: context.signal,
				...identity,
				metadata: { jobName: job.name, attempt: context.attempt ?? 1 },
			};
		},
		recoveryEnvelope: (failure) => ({
			kind: 'command',
			actor: { kind: 'system', policy: 'queue.recovery' },
			metadata: { phase: 'queue-recovery', ...(failure ? { jobName: failure.jobName } : {}) },
		}),
	});
}

export type { QueueInvocation, QueueInvocationConfig, QueueServices };
export { createFailedJobService, createQueueServices, createSystemQueueServices };
