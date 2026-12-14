/** PostgreSQL INT4 identities are numbers; INT8 identities remain lossless decimal text. */
type FailedJobId = number | string;

interface FailedJobRecord {
	id: FailedJobId;
	job_name: string;
	job_id?: string | null;
	handoff?: string | null;
	delivery_key?: string | null;
	payload: Record<string, unknown>;
	exception: string;
	failed_at: Date;
}

export type { FailedJobId, FailedJobRecord };
