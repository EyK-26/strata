import type { AppDefinition, ApplicationAuthServices } from '@getstrata/bootstrap/application';
import type { PublicTenancyOptions } from '@getstrata/core/tenant/publicTenantHost';

export function staticPublicTenancy(
	definition: AppDefinition<ApplicationAuthServices>,
	hostname: string,
): ReturnType<PublicTenancyOptions['resolveTenantId']> | undefined {
	return definition.publicTenancy?.resolveTenantId(hostname);
}
