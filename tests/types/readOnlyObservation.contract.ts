/** Compiled by the type check; never executed. */

import type { Application } from '#core/contracts/application';
import { createOwnedReadOnlyObservation } from '#core/database/ownedReadOnlyObservation';
import type { DatabaseSession, SqlStatement } from '#core/database/session';
import type {
	FailedJobObservation,
	ReadOnlyObservationExecutor,
} from '#core/queue/failedJobMetrics';

export async function readOnlyObservationContract(
	observe: FailedJobObservation,
	application: Application,
) {
	const value: number = await observe(1000, async (executor) => {
		const rows = await executor.execute<{ id: number }>({
			text: 'SELECT id FROM source LIMIT 1',
			params: [],
		});

		return rows[0]?.id ?? 0;
	});

	const owned = createOwnedReadOnlyObservation(application);

	await owned(1000, async () => value);
	// @ts-expect-error The selected pool owns observation scope.
	createOwnedReadOnlyObservation(application, undefined, { postgresPolicy: 'bypass' });
	// @ts-expect-error Observation requires an explicit deadline.
	owned(async () => 1);
	// @ts-expect-error A bounded observer cannot manufacture canonical transaction authority.
	const session: DatabaseSession = {} as ReadOnlyObservationExecutor;

	void session;
}

/** Session execution keeps the same statement contract as the narrow observer. */
export function sessionStatementCompatibility(
	root: DatabaseSession,
	observer: ReadOnlyObservationExecutor,
	statement: SqlStatement,
): [Promise<readonly unknown[]>, Promise<readonly unknown[]>] {
	return [root.execute(statement), observer.execute(statement)];
}
