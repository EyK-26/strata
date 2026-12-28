import type { Application } from '#core/contracts/application';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '#core/contracts/executionOwnership';
import type { ServiceToken } from '#core/contracts/token';
import type { DatabaseSession } from '#core/database/session';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { createScopedPolicy } from '#core/workspace/scopedDatabasePolicy';
import { workspaceContext } from '#core/workspace/workspaceContext';

import type { PersistenceInvocation } from './persistenceContracts';

/** Composition captures an owner, never a startup execution session. */
export function createPersistenceInvocation(
	application: Application,
	session: ServiceToken<DatabaseSession> = DATABASE_SESSION_TOKEN,
): PersistenceInvocation {
	return (envelope, work, options) =>
		workspaceContext.exit(() =>
			application.run(
				envelope,
				(scope) => {
					const database = scope.resolve(session);

					const policy = createScopedPolicy(
						scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN),
						scope.context,
						database,
					);

					return work(Object.freeze({ database, policy }), scope.context);
				},
				options,
			),
		);
}
