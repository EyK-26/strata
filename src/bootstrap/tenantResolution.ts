import type { PersistenceInvocation, SelectedSession } from '@getstrata/core/contracts/persistence';
import type { QueueTenantResolver } from '@getstrata/core/queue/createAppQueue';
import { resolveTenant } from '@getstrata/core/tenant/resolveTenant';
import type { TenantContext } from '@getstrata/core/tenant/tenantContext';

type DatabaseTenantResolver = (
	database: SelectedSession,
	id: number,
) => Promise<TenantContext | null>;

/**
 * Turns an application's database tenant resolver into one that execution entry points can call
 * with only a tenant id. RLS callers supply their isolated operations invocation: the tenant
 * row must be read before any tenant scope exists.
 */
function createPrivilegedTenantResolver(
	invoke: PersistenceInvocation,
	resolve: DatabaseTenantResolver | Readonly<{ activeOnly: boolean }>,
): QueueTenantResolver {
	return (id) =>
		invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'tenant.resolve' } },
			// A single built-in SELECT has PostgreSQL's implicit statement transaction.
			// A custom resolver may perform several operations and must retain its scope.
			({ database }) =>
				typeof resolve === 'function'
					? database.transaction((selected) => resolve(selected, id))
					: resolveTenant(database, id, resolve),
		);
}

export type { DatabaseTenantResolver };
export { createPrivilegedTenantResolver };
