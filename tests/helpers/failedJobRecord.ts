import type { FailedJobRecord } from '#core/queue/types';

/** A stored failure, for a queue that is asked to run it again. */
export function failedJobRecord(
	fields: Pick<FailedJobRecord, 'job_name' | 'job_id'> & Partial<FailedJobRecord>,
): FailedJobRecord {
	return { id: 1, payload: {}, exception: 'fixture failure', failed_at: new Date(0), ...fields };
}
