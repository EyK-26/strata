import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import { DB } from '@getstrata/core/database/model';

/** Select the business database after the invocation has admitted a fresh execution. */
export function withApplicationModelScope(invoke: PersistenceInvocation): PersistenceInvocation {
	return (envelope, work, options) =>
		invoke(
			envelope,
			(ports, execution) => DB.run(ports.database, () => work(ports, execution)),
			options,
		);
}
