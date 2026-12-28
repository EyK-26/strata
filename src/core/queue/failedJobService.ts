import { RecordNotFoundError } from '../database/errors';
import type { DatabaseSession } from '../database/session';

import { failedJobTable } from './failedJobTable';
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
	workspace: 'Workspace resolution failed',
	unregistered: 'Job is not registered',
	factory: 'Job construction failed',
	handler: 'Job handler failed',
	execution: 'Execution finalization failed',
	interrupted: 'Worker did not record its last attempt',
} as const;

type FailureStage = keyof typeof reasons;

/** The rest of the exception is privileged. Only recognize fixed diagnostic labels. */
function failedJobReason(exception: string): string {
	for (const reason of Object.values(reasons)) {
		if (exception.startsWith(reason + '\n')) {
			return reason;
		}
	}

	return 'See worker diagnostics';
}

class FailedJobService {
	constructor(private readonly database: DatabaseSession) {}

	async recordFailure(input: {
		jobName: string;
		jobId: string;
		handoff?: string;
		/** Stable across reclaims of the same transport entry only. */
		deliveryKey?: string;
		payload: Record<string, unknown>;
		exception: string;
	}): Promise<FailedJobRecord> {
		const values = {
			job_name: input.jobName,
			job_id: input.jobId,
			...(input.handoff === undefined ? {} : { handoff: input.handoff }),
			...(input.deliveryKey === undefined ? {} : { delivery_key: input.deliveryKey }),
			payload: input.payload,
			exception: input.exception,
			failed_at: new Date(),
		};

		const table = this.database.table(failedJobTable);

		// Reclaims keep the original recovery record. Only the conflict key is written.
		const row =
			input.deliveryKey === undefined || input.deliveryKey === null
				? await table.create(values)
				: await table.upsert(values, ['delivery_key'], ['delivery_key']);

		if (!row) {
			throw new Error('Failure storage returned no recovery record.');
		}

		return row;
	}

	/** Refresh an inline retry's recovery record without replacing its row identity or payload. */
	async recordRetryFailure(
		id: FailedJobRecord['id'],
		input: Parameters<FailedJobService['recordFailure']>[0],
	): Promise<FailedJobRecord> {
		assertFailedJobId(id);

		const record = await this.database.table(failedJobTable).updateById(id, {
			job_id: input.jobId,
			exception: input.exception,
			failed_at: new Date(),
		});

		if (!record) {
			throw new RecordNotFoundError(`failed_job ${String(id)} was not found.`);
		}

		return record;
	}

	listRecent(limit = 50): Promise<FailedJobRecord[]> {
		return this.database
			.table(failedJobTable)
			.limit(limit)
			.orderBy({ column: 'failed_at', direction: 'DESC' })
			.get();
	}

	/** The id of the newest record, to end a walk over those that exist now. */
	async newestId(): Promise<FailedJobId | undefined> {
		const [row] = await this.database.execute<{ id: FailedJobId | null }>({
			text: 'SELECT max(id) AS id FROM failed_job',
			params: [],
		});

		return row?.id ?? undefined;
	}

	/** The next hundred ids after `after` up to `through`, oldest first. */
	async idsAfter(after: FailedJobId, through: FailedJobId): Promise<FailedJobId[]> {
		const rows = await this.database.execute<{ id: FailedJobId }>({
			text: 'SELECT id FROM failed_job WHERE id > $1 AND id <= $2 ORDER BY id LIMIT 100',
			params: [after, through],
		});

		return rows.map(({ id }) => id);
	}

	/** Look up diagnostic fields without reading the recovery payload or handoff. */
	async findFailure(
		id: FailedJobId,
	): Promise<Pick<FailedJobRecord, 'id' | 'job_name' | 'job_id' | 'failed_at' | 'exception'>> {
		assertFailedJobId(id);

		const [record] = await this.database
			.table(failedJobTable)
			.where({ id })
			.project(['id', 'job_name', 'job_id', 'failed_at', 'exception'], 1);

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

		const failedJob = await this.database.table(failedJobTable).findById(id);

		if (!failedJob) {
			throw new Error(`Failed job ${id} not found.`);
		}

		if ((await enqueue(failedJob)) !== false) {
			await this.database.table(failedJobTable).deleteById(id);
		}

		return failedJob;
	}

	async delete(id: FailedJobId): Promise<void> {
		assertFailedJobId(id);

		const deleted = await this.database.table(failedJobTable).deleteById(id);

		if (!deleted) {
			throw new Error(`Failed job ${id} not found.`);
		}
	}

	async flush(): Promise<number> {
		// A table delete needs a condition; every row has an id.
		return this.database.table(failedJobTable).whereNotNull('id').delete();
	}
}

export type { FailureStage };
export { assertFailedJobId, FailedJobService, failedJobReason, reasons as jobFailureReasons };
export default FailedJobService;
