/** Compiled against source and packaged declarations; not executed. */
import type { DatabaseSession } from '@getstrata/core/database/session';
import type { QueueServices } from '@getstrata/core/queue/createAppQueue';
import { failedJobRepository } from '@getstrata/core/queue/failedJobRepository';
import type { FailedJobId, FailedJobRecord } from '@getstrata/core/queue/types';

export async function failedJobIdentityContract(database: DatabaseSession, queue: QueueServices) {
	const repository = database.repository(failedJobRepository);

	const id: FailedJobId = '9223372036854775807';

	const row: FailedJobRecord = await repository.findByIdOrThrow(id);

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
	await repository.findById({ value: id });
	void preserved;
	void numeric;
}
