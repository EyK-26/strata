import type FailedJobRepository from './failedJobRepository';
import type { FailedJobId, FailedJobRecord } from './types';

/** Reject rounded numeric inputs while accepting the complete positive PostgreSQL BIGINT range. */
function assertFailedJobId(id: unknown): asserts id is FailedJobId {
	if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) {
		return;
	}

	if (
		typeof id === 'string' &&
		/^[1-9]\d{0,18}$/u.test(id) &&
		BigInt(id) <= 9_223_372_036_854_775_807n
	) {
		return;
	}

	throw new TypeError(
		'Failed job id must be a positive safe integer or PostgreSQL bigint decimal string.',
	);
}

const reasons = {
	tenant: 'Workspace resolution failed',
	unregistered: 'Job is not registered',
	factory: 'Job construction failed',
	handler: 'Job handler failed',
	execution: 'Execution finalization failed',
} as const;

type FailureStage = keyof typeof reasons;

/** The rest of the exception is privileged. Only recognize fixed diagnostic labels. */
function failedJobReason(exception: string): string {
	for (const reason of Object.values(reasons)) {
		if (exception.startsWith(reason + '\n')) {
			return reason;
		}
	}

	if (exception === 'Streams job cancelled' || exception === 'Streams job deadline exceeded') {
		return exception;
	}

	return 'See worker diagnostics';
}

class FailedJobService {
	constructor(private readonly repository: FailedJobRepository) {}

	async recordFailure(input: {
		jobName: string;
		jobId: string;
		handoff?: string;
		/** Stable across reclaims of the same transport entry only. */
		deliveryKey?: string;
		payload: Record<string, unknown>;
		exception: string;
	}): Promise<FailedJobRecord> {
		return await this.repository.create({
			job_name: input.jobName,
			job_id: input.jobId,
			...(input.handoff === undefined ? {} : { handoff: input.handoff }),
			...(input.deliveryKey === undefined ? {} : { delivery_key: input.deliveryKey }),
			payload: input.payload,
			exception: input.exception,
			failed_at: new Date(),
		});
	}

	/** Refresh an inline retry's recovery record without replacing its row identity or payload. */
	async recordRetryFailure(
		id: FailedJobRecord['id'],
		input: Parameters<FailedJobService['recordFailure']>[0],
	): Promise<FailedJobRecord> {
		assertFailedJobId(id);

		return this.repository.updateByIdOrThrow(id, {
			job_id: input.jobId,
			exception: input.exception,
			failed_at: new Date(),
		});
	}

	listRecent(limit = 50): Promise<FailedJobRecord[]> {
		return this.repository.findAll({
			limit,
			orderBy: { column: 'failed_at', direction: 'DESC' },
		});
	}

	/** Look up diagnostic fields without reading the recovery payload or handoff. */
	async findFailure(
		id: FailedJobId,
	): Promise<Pick<FailedJobRecord, 'id' | 'job_name' | 'job_id' | 'failed_at' | 'exception'>> {
		assertFailedJobId(id);

		const record = await this.repository.firstOrNull(
			{ id },
			{
				select: ['id', 'job_name', 'job_id', 'failed_at', 'exception'].map((column) => ({
					kind: 'column',
					table: 'failed_job',
					column,
				})),
			},
		);

		if (!record) {
			throw new Error(`Failed job ${id} not found.`);
		}

		return record;
	}

	/** Delete only after admission succeeds; false retains a failed inline replay's record. */
	async retry(
		id: FailedJobId,
		enqueue: (record: FailedJobRecord) => Promise<void> | Promise<boolean>,
	): Promise<FailedJobRecord> {
		if (typeof enqueue !== 'function') {
			throw new Error('Failed-job retry requires an admission callback.');
		}

		assertFailedJobId(id);

		const failedJob = await this.repository.findByIdOrThrow(
			id,
			(jobId) => new Error(`Failed job ${jobId} not found.`),
		);

		if ((await enqueue(failedJob)) !== false) {
			await this.repository.deleteById(id);
		}

		return failedJob;
	}

	async delete(id: FailedJobId): Promise<void> {
		assertFailedJobId(id);

		const deleted = await this.repository.deleteById(id);

		if (!deleted) {
			throw new Error(`Failed job ${id} not found.`);
		}
	}

	async flush(): Promise<number> {
		const jobs = await this.repository.findAll();

		let deleted = 0;

		for (const job of jobs) {
			assertFailedJobId(job.id);

			if (await this.repository.deleteById(job.id)) {
				deleted += 1;
			}
		}

		return deleted;
	}
}

export type { FailureStage };
export { assertFailedJobId, FailedJobService, failedJobReason, reasons as jobFailureReasons };
export default FailedJobService;
