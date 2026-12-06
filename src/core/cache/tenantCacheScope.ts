import { createAsyncContextStore } from '../runtime/asyncContextStore';
import { currentTenant, type TenantContext } from '../tenant/tenantContext';

import type { CacheScopeResolver } from './scopedCacheStore';

type ExplicitScope = { readonly scope: string | null };

const explicitCacheScope = createAsyncContextStore<ExplicitScope>('@getstrata/cacheScope');

const TENANT_SCOPE = /^tenant:[1-9]\d*$/;

/** The cache partition owned by a tenant. */
function tenantCacheScope(tenant: Pick<TenantContext, 'id'>): string {
	if (!Number.isSafeInteger(tenant.id) || tenant.id <= 0) {
		throw new TypeError('Tenant cache scope requires a positive integer tenant id.');
	}

	return `tenant:${tenant.id}`;
}

function isTenantCacheScope(scope: unknown): scope is string {
	return typeof scope === 'string' && TENANT_SCOPE.test(scope);
}

/**
 * The active tenant's partition, unless work runs in an explicit scope. Outside any
 * tenant (system jobs, CLI commands, boot) this is null: the application-wide cache.
 */
const resolveTenantCacheScope: CacheScopeResolver = () => {
	const explicit = explicitCacheScope.getStore();

	if (explicit) {
		return explicit.scope;
	}

	const tenant = currentTenant();

	return tenant ? tenantCacheScope(tenant) : null;
};

/**
 * Runs `work` against a known cache partition regardless of ambient tenant context,
 * e.g. a system job invalidating the tags of the tenant whose write enqueued it.
 * Pass null for the application-wide cache.
 */
function runInCacheScope<T>(scope: string | null, work: () => Promise<T>): Promise<T> {
	if (scope !== null && !isTenantCacheScope(scope)) {
		throw new TypeError('Invalid tenant cache scope.');
	}

	return explicitCacheScope.run(Object.freeze({ scope }), work);
}

export { isTenantCacheScope, resolveTenantCacheScope, runInCacheScope, tenantCacheScope };
