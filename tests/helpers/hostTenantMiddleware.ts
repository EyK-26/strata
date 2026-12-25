import {
	createPublicTenantSelector,
	type PublicTenancyOptions,
} from '@getstrata/core/tenant/publicTenantHost';
import { runWithTenant } from '@getstrata/core/tenant/tenantContext';
import { resolveHostTenant, type TenantResolver } from '@getstrata/core/tenant/tenantMiddleware';

export interface HostTenantOptions {
	readonly production: boolean;
	readonly allowDevHeaders: boolean;
	readonly resolveTenant: TenantResolver;
	readonly publicTenancy?: PublicTenancyOptions;
}

/** Runs a handler inside the tenant the request's host selects, as the HTTP kernel does. */
export function hostTenantMiddleware(options: HostTenantOptions) {
	const select = options.publicTenancy
		? createPublicTenantSelector(options.publicTenancy)
		: undefined;

	return async (request: Request, next: () => Promise<Response>) => {
		const tenant = await resolveHostTenant(request, options, options.resolveTenant, select);

		return await runWithTenant(tenant, next);
	};
}
