import type { Decisions } from './decisions.ts';

/** The application's account capabilities: routes, services and models follow from them. */
function renderAuthConfig(decisions: Decisions): string {
	const { extras } = decisions;

	const guards = [...(decisions.token ? ['api'] : []), ...(decisions.cookie ? ['session'] : [])];

	const settings = [
		'model: User,',
		`guards: ${JSON.stringify(guards)},`,
		`registration: ${extras.registration},`,
		// Each flag is written out: `strata install` switches it on.
		`passkeys: ${extras.passkeys},`,
		`github: ${extras.github},`,
		`oidc: ${extras.oidc},`,
		`saml: ${extras.saml},`,
		`scim: ${extras.scim},`,
		// Stored in code, so every environment reads and writes addresses the same way.
		'encryptEmail: false,',
	];

	return `import { defineAuth } from "@getstrata/framework/auth";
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
