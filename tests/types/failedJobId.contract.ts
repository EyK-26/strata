/** Compiled against source and packaged declarations; not executed. */
import type { DatabaseSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';
import type { QueueServices } from '@getstrata/core/queue/createAppQueue';
import type { FailedJobId, FailedJobRecord } from '@getstrata/core/queue/types';

export async function failedJobIdentityContract(database: DatabaseSession, queue: QueueServices) {
	const table = database.table(
		defineTable<FailedJobRecord, 'id'>({ name: 'failed_job', primaryKey: 'id', columns: ['id'] }),
	);

	const id: FailedJobId = '9223372036854775807';

	const row: FailedJobRecord | null = await table.findById(id);

	if (!row) {
		throw new Error('Missing failed job.');
	}

	const preserved: number | string = row.id;

	await queue.retry(id, async (failure) => {
		const identity: number | string = failure.id;

		void identity;
	});
	await queue.delete(id);
	// @ts-expect-error A PostgreSQL BIGINT result need not fit a JavaScript number.
	const numeric: number = row.id;

	// @ts-expect-error JavaScript bigint is not the driver's public identity representation.
	await queue.delete(1n);
	// @ts-expect-error Arbitrary objects are not recovery identities.
	await table.findById({ value: id });
	void preserved;
	void numeric;
}
