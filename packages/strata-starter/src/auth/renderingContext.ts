import type { StarterFeaturePlan } from '../featurePlan.ts';

// The compiler owns capability policy; the renderers read its decisions through this view.
export function createAuthRenderingContext(plan: StarterFeaturePlan) {
	const { cookie, htmlAuth, github, oidc, saml, mfa, bearerApi } = plan.decisions;

	return {
		plan,
		cookie,
		htmlAuth,
		github,
		oidc,
		saml,
		mfa,
		verify: plan.decisions.emailVerification,
		bearerApi,
		jsonCookieAccounts: cookie,
	};
}

export type AuthRenderingContext = ReturnType<typeof createAuthRenderingContext>;
