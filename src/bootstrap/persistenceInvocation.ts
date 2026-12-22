import type { Application } from '@getstrata/core/contracts/application';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '@getstrata/core/contracts/executionOwnership';
import type { ServiceToken } from '@getstrata/core/contracts/token';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { createScopedPolicy } from '@getstrata/core/tenant/scopedDatabasePolicy';
import { tenantContext } from '@getstrata/core/tenant/tenantContext';

import type { PersistenceInvocation } from './persistenceContracts';

/** Composition captures an owner, never a startup execution session. */
export function createPersistenceInvocation(
	application: Application,
	connection: string | ServiceToken<DatabaseSession>,
): PersistenceInvocation {
	if (typeof connection === 'string' && !connection.trim()) {
		throw new TypeError('A configured persistence connection is required.');
	}

	return (envelope, work, options) =>
		tenantContext.exit(() =>
			application.run(
				envelope,
				(scope) => {
					const database =
						typeof connection === 'string'
							? scope.resolve(DATABASE_SESSION_TOKEN).connection(connection)
							: scope.resolve(connection);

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
