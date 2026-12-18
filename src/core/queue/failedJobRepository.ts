import { defineRepository, type RepositoryBinding } from '@getstrata/core/database/definitions';
import type { MutationValues } from '@getstrata/core/database/types';

import { BaseRepository } from '#strata-orm-runtime';

import { failedJobTable } from './failedJobTable';
import type { FailedJobRecord } from './types';

class FailedJobRepository extends BaseRepository<FailedJobRecord, 'id'> {
	constructor(private readonly selected: RepositoryBinding<FailedJobRecord, 'id'>) {
		super(selected);
	}

	override async create(values: MutationValues<FailedJobRecord>): Promise<FailedJobRecord> {
		// This table owns the timestamp storage mapping. Bun's PostgreSQL JSONB codec
		// serializes the payload object itself; a JSON string would become a JSONB string.
		const stored = {
			...values,
			...(values.failed_at === undefined
				? {}
				: { failed_at: this.selected.dialect.timestampValue(values.failed_at) }),
		} as MutationValues<FailedJobRecord>;

		// Keep the first failure intact when a lease lapses during the SQL write.
		// Updating only the conflict key returns that same row atomically.
		const row =
			values.delivery_key === undefined || values.delivery_key === null
				? await super.create(stored)
				: await super.upsert(stored, ['delivery_key'], ['delivery_key']);

		if (!row) {
			throw new Error('Failure storage returned no recovery record.');
		}

		return row;
	}
}

const failedJobRepository = defineRepository({
	name: 'core.failedJobs',
	table: failedJobTable,
	dependencies: [] as const,
	create: (binding) => new FailedJobRepository(binding),
});

export { FailedJobRepository, failedJobRepository };
export default FailedJobRepository;
