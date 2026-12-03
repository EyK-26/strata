import type { AppDefinition, ApplicationAuthServices } from '@getstrata/bootstrap/application';
import type { PublicTenancyOptions } from '@getstrata/core/tenant/publicTenantHost';

export function staticPublicTenancy(
	definition: AppDefinition<ApplicationAuthServices>,
	hostname: string,
): ReturnType<PublicTenancyOptions['resolveTenantId']> | undefined {
	return definition.publicTenancy?.resolveTenantId(hostname);
}

export const createContextProviders: NonNullable<
	AppDefinition<ApplicationAuthServices>['createContextProviders']
> = (environment) => [
	{
		name: 'fixture.label',
		register({ config }) {
			config.set('fixture.label', environment.FIXTURE_LABEL ?? '');
		},
	},
];
