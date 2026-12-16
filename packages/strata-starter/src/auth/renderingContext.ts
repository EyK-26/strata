import type { StarterFeaturePlan } from '../featurePlan.ts';

// The compiler owns capability policy; this context adds only rendered SQL fragments.
export function createAuthRenderingContext(plan: StarterFeaturePlan) {
	const { cookie, htmlAuth, github, oidc, saml, mfa, bearerApi } = plan.decisions;

	const jsonCookieAccounts = cookie;

	const jsonAccounts = cookie || bearerApi;

	const verify = plan.decisions.emailVerification;

	const tenantInsert = plan.decisions.schemaTenants;

	const tenantCreateField = tenantInsert
		? `
                tenant_id: establishedTenantId(ports),`
		: '';

	const samlTenantCreateField = tenantInsert
		? `
                  tenant_id: establishedTenantId(ports),`
		: '';

	return {
		plan,
		cookie,
		htmlAuth,
		github,
		oidc,
		saml,
		mfa,
		verify,
		bearerApi,
		jsonCookieAccounts,
		jsonAccounts,
		tenantInsert,
		tenantCreateField,
		samlTenantCreateField,
	};
}

export type AuthRenderingContext = ReturnType<typeof createAuthRenderingContext>;
