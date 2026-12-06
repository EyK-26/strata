import type { DatabaseSession, TransactionSession } from '../database/session';

import type { ScopedPolicy } from './scopedDatabasePolicy';
import { type ExecutionTenant, runWithTenant, type TenantContext } from './tenantContext';

export function runWithTenantDatabase<T>(
	selected: DatabaseSession | TransactionSession,
	policy: ScopedPolicy,
	tenant: TenantContext | ExecutionTenant,
	callback: (child: TransactionSession) => T | Promise<T>,
): Promise<T> {
	return policy.run(selected, { kind: 'tenant', tenantId: tenant.id }, (child) =>
		// Execution tenants may omit `slug`; the runtime already installs them as the
		// current tenant (see runInJobTenant), so this only widens the accepted input.
		runWithTenant(tenant as TenantContext, () => callback(child)),
	);
}
