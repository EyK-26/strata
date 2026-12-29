interface FailedJobRecord {
	id: number;
	job_name: string;
	job_id: string;
	handoff?: string | null;
	delivery_key?: string | null;
	payload: Record<string, unknown>;
	exception: string;
	failed_at: Date;
}

export type { FailedJobRecord };
