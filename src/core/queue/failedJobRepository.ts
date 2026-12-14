import { defineRepository, type RepositoryBinding } from '@getstrata/core/database/definitions';
import type { MutationValues, QueryOptions } from '@getstrata/core/database/types';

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

		return hydrateFailure(row);
	}

	override async findAll(options: QueryOptions<FailedJobRecord> = {}): Promise<FailedJobRecord[]> {
		const rows = await super.findAll(options);

		// Selections are driver projections. An alias named payload/failed_at need
		// not represent stored JSON/a timestamp and must not be coerced as one.
		return options.select?.length ? rows : rows.map(hydrateFailure);
	}
}

function hydrateFailure(row: FailedJobRecord): FailedJobRecord {
	const result = { ...row };

	// A payload a writer serialized itself is stored as a JSONB string; read the object it
	// encodes. PostgreSQL returns failed_at as a Date already. INT8 ids stay decimal text;
	// converting them to Number here would round identities above Number.MAX_SAFE_INTEGER.
	if (typeof row.payload === 'string') {
		result.payload = JSON.parse(row.payload);
	}

	return result;
}

const failedJobRepository = defineRepository({
	name: 'core.failedJobs',
	table: failedJobTable,
	dependencies: [] as const,
	create: (binding) => new FailedJobRepository(binding),
});

export { FailedJobRepository, failedJobRepository };
export default FailedJobRepository;
