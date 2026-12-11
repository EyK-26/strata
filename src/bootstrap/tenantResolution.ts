import type { PersistenceInvocation, SelectedSession } from '@getstrata/core/contracts/persistence';
import type { QueueTenantResolver } from '@getstrata/core/queue/createAppQueue';
import type { TenantContext } from '@getstrata/core/tenant/tenantContext';

type DatabaseTenantResolver = (
	database: SelectedSession,
	id: number,
) => Promise<TenantContext | null>;

/**
 * Turns an application's database tenant resolver into one that execution entry points can call
 * with only a tenant id. The lookup runs as a privileged system command: under RLS it bypasses
 * tenant isolation, because the tenant row must be read before any tenant scope exists.
 */
function createPrivilegedTenantResolver(
	invoke: PersistenceInvocation,
	tenancy: string | undefined,
	resolve: DatabaseTenantResolver,
): QueueTenantResolver {
	return (id) =>
		invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'tenant.resolve' } },
			({ database, policy }) =>
				tenancy === 'rls'
					? policy.run(database, { kind: 'bypass' }, (selected) => resolve(selected, id))
					: database.transaction((selected) => resolve(selected, id)),
		);
}

export type { DatabaseTenantResolver };
export { createPrivilegedTenantResolver };
