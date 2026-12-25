import type { StarterFeaturePlan } from './featurePlan.ts';

/** The application's account capabilities: routes, services and models follow from them. */
function renderAuthConfig(plan: StarterFeaturePlan): string {
	const d = plan.decisions;

	const settings = [
		'model: User,',
		`guards: ${JSON.stringify(d.authMechanisms)},`,
		`registration: ${plan.layers.registration === true},`,
		...(d.emailVerification ? [] : ['emailVerification: false,']),
		...(d.mfa ? [] : ['mfa: false,']),
		// Each flag is written out: `strata install` switches it on.
		`passkeys: ${plan.layers.passkeys === true},`,
		`github: ${d.github},`,
		`oidc: ${d.oidc},`,
		`saml: ${d.saml},`,
		`scim: ${d.scim},`,
		// Extra grants on top of ordinary application abilities. Platform roles never select these.
		...(d.rls
			? [
					'workspaceGrants: {\n    owner: ["workspace:manage"],\n    admin: ["workspace:manage"],\n    member: [],\n  },',
				]
			: []),
	];

	return `import { defineAuth } from "@getstrata/bootstrap/auth/accounts";
import { User } from "../models/User.ts";

/**
 * What this application's accounts can do. A change here adds or removes the routes; pages
 * under resources/js/pages/auth stay yours. Provider settings come from the environment.
 */
export default defineAuth({
  ${settings.join('\n  ')}
});
`;
}

export { renderReactPages, renderSiteCss } from './renderAuthViews.ts';
export { renderAuthConfig };
