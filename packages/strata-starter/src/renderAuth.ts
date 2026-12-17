import type { StarterFeaturePlan } from './featurePlan.ts';

function renderAuthDirectory(plan: StarterFeaturePlan): string | null {
	if (!plan.decisions.users) {
		return null;
	}

	return `import { defineAccountDirectory, type AccountRecord } from "@getstrata/bootstrap/auth/accounts";
import { User } from "../models/User.ts";
${plan.decisions.token ? 'import { ApiToken } from "../models/ApiToken.ts";' : ''}

export type StarterAuthUserRecord = AccountRecord;

// Read and write account emails through the account services (\`services.accounts\`), which
// bind the application's field-encryption keyring to this directory.
export const accounts = defineAccountDirectory({
  model: User,${plan.decisions.token ? '\n  tokenModel: ApiToken,' : ''}
  rls: ${plan.decisions.rls},
  emailLookup: true,
});

export const { withAuthIdentifier } = accounts;
`;
}

function renderAuthConfig(plan: StarterFeaturePlan): string {
	const d = plan.decisions;

	return `import { defineAuth } from "@getstrata/bootstrap/auth/accounts";
${d.saml ? 'import { readSamlEnvOptions } from "@getstrata/core/auth/saml/samlServiceProvider";\n' : ''}${d.tenantUsers ? 'import type { WorkspaceGrants } from "@getstrata/bootstrap/membershipService";\n\n// Extra grants on top of ordinary application abilities. Platform roles never select these.\nexport const workspaceGrants = {\n  owner: ["workspace:manage"],\n  admin: ["workspace:manage"],\n  member: [],\n} as const satisfies WorkspaceGrants;\n' : ''}
export default defineAuth({
  guards: ${JSON.stringify(d.authMechanisms)},${d.github ? '\n  github: true,' : ''}${d.oidc ? '\n  oidc: true,' : ''}${d.saml ? '\n  saml: readSamlEnvOptions,' : ''}${d.scim ? '\n  scim: true,' : ''}
});
`;
}

function renderAuthProvider(plan: StarterFeaturePlan): string {
	const d = plan.decisions;

	if (d.users) {
		return `import { createAccountServices } from "@getstrata/bootstrap/auth/accounts";
import type { ApplicationAuthOptions } from "@getstrata/bootstrap/application";
import { createServiceToken } from "@getstrata/core/contracts/token";
import authConfig${d.tenantUsers ? ', { workspaceGrants }' : ''} from "../config/auth.ts";
import { accounts } from "./authDirectory.ts";
${d.pendingMfa ? 'import { createPendingMfaHelpers } from "./pendingMfa.ts";' : ''}

export function createStarterAuthServices(options: ApplicationAuthOptions) {
  if (typeof options.dispatchPasswordReset !== "function") {
    throw new TypeError("Account services require password reset dispatch.");
  }

  const services = createAccountServices(options, { ...authConfig, serverViews: ${d.serverViews}, tenantTable: ${d.tenantTable},${d.tenantUsers ? ' workspaceGrants,' : ''}${d.htmlAuth && d.mfa ? ' passwordConfirmFallbackPath: "/account/mfa",' : ''} }, accounts);

  return Object.freeze({
    ...services,
    dispatchPasswordReset: options.dispatchPasswordReset,${d.serverViews ? '\n    flash: services.flash!,' : ''}${d.tenantUsers ? '\n    workspace: services.workspace!,' : ''}${d.pendingMfa ? '\n    pendingMfa: createPendingMfaHelpers({secret: options.sessionSecret!, production: options.production, environment: options.environment}),' : ''}
  });
}

export type StarterAuthServices = ReturnType<typeof createStarterAuthServices>;

export const STARTER_AUTH_SERVICES = createServiceToken<StarterAuthServices>("starter.auth.services");
`;
	}

	return `import { createGuestServices, type AccountServicesOptions } from "@getstrata/bootstrap/auth/accounts";
import { createServiceToken } from "@getstrata/core/contracts/token";
import authConfig from "../config/auth.ts";

export function createStarterAuthServices(options: AccountServicesOptions) {
  return createGuestServices(options, { ...authConfig, serverViews: ${d.serverViews}, tenantTable: ${d.tenantTable} });
}

export type StarterAuthServices = ReturnType<typeof createStarterAuthServices>;

export const STARTER_AUTH_SERVICES = createServiceToken<StarterAuthServices>("starter.auth.services");
`;
}

export { renderAuthModule, renderPendingMfaTs, renderSiteModule } from './renderAuthFlows.ts';
export { renderReactPages, renderSiteCss } from './renderAuthViews.ts';
export { renderAuthConfig, renderAuthDirectory, renderAuthProvider };
