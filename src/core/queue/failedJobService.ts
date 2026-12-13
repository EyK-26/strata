import type FailedJobRepository from './failedJobRepository';
import type { FailedJobRecord } from './types';

class FailedJobService {
	constructor(private readonly repository: FailedJobRepository) {}

	async recordFailure(input: {
		jobName: string;
		jobId?: string;
		handoff?: string;
		payload: Record<string, unknown>;
		exception: string;
	}): Promise<FailedJobRecord> {
		return await this.repository.create({
			job_name: input.jobName,
			job_id: input.jobId ?? null,
			...(input.handoff === undefined ? {} : { handoff: input.handoff }),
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
		return this.repository.updateByIdOrThrow(id, {
			...(input.jobId === undefined ? {} : { job_id: input.jobId }),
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

	/** Delete only after admission succeeds; false retains a failed inline replay's record. */
	async retry(
		id: number,
		enqueue: (record: FailedJobRecord) => Promise<void> | Promise<boolean>,
	): Promise<FailedJobRecord> {
		if (typeof enqueue !== 'function') {
			throw new Error('Failed-job retry requires an admission callback.');
		}

		const failedJob = await this.repository.findByIdOrThrow(
			id,
			(jobId) => new Error(`Failed job ${jobId} not found.`),
		);

		if ((await enqueue(failedJob)) !== false) {
			await this.repository.deleteById(id);
		}

		return failedJob;
	}

	async delete(id: number): Promise<void> {
		const deleted = await this.repository.deleteById(id);

		if (!deleted) {
			throw new Error(`Failed job ${id} not found.`);
		}
	}

	async flush(): Promise<number> {
		const jobs = await this.repository.findAll();

		let deleted = 0;

		for (const job of jobs) {
			if (await this.repository.deleteById(job.id)) {
				deleted += 1;
			}
		}

		return deleted;
	}
}

export { FailedJobService };
export default FailedJobService;
