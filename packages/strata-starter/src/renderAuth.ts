import type { StarterFeaturePlan } from './featurePlan.ts';

function renderAuthDirectory(plan: StarterFeaturePlan): string {
	const d = plan.decisions;

	return `import { defineAccountDirectory, type AccountRecord } from "@getstrata/bootstrap/auth/accounts";
import { User } from "../models/User.ts";
import { AuthOneTimeToken } from "../models/AuthOneTimeToken.ts";
${d.token ? 'import { ApiToken } from "../models/ApiToken.ts";' : ''}

export type StarterAuthUserRecord = AccountRecord;

// Read and write account emails through the account services (\`services.accounts\`), which
// bind the application's field-encryption keyring and token pepper to this directory.
export const accounts = defineAccountDirectory({
  model: User,${d.token ? '\n  tokenModel: ApiToken,' : ''}
  oneTimeTokenModel: AuthOneTimeToken,
  rls: ${d.rls},
  emailLookup: true,${d.mfa ? '\n  mfa: true,' : ''}${d.schemaTenants ? '\n  tenantColumn: true,' : ''}${plan.layers.passkeys ? '\n  passkeys: true,' : ''}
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

	return `import { createAccountServices } from "@getstrata/bootstrap/auth/accounts";
import type { ApplicationAuthOptions } from "@getstrata/bootstrap/application";
import { createServiceToken } from "@getstrata/core/contracts/token";
import authConfig${d.tenantUsers ? ', { workspaceGrants }' : ''} from "../config/auth.ts";
import { accounts } from "./authDirectory.ts";

// The selected guards shape the services: a capability the configuration selects is present.
export function createStarterAuthServices(options: ApplicationAuthOptions) {
  return createAccountServices(options, { ...authConfig, serverViews: ${d.serverViews}, tenantTable: ${d.tenantTable},${d.tenantUsers ? ' workspaceGrants,' : ''}${d.htmlAuth && d.mfa ? ' passwordConfirmFallbackPath: "/account/mfa",' : ''} }, accounts);
}

export type StarterAuthServices = ReturnType<typeof createStarterAuthServices>;

export const STARTER_AUTH_SERVICES = createServiceToken<StarterAuthServices>("starter.auth.services");
`;
}

export { renderSiteModule } from './renderAuthFlows.ts';
export { renderReactPages, renderSiteCss } from './renderAuthViews.ts';
export { renderAuthConfig, renderAuthDirectory, renderAuthProvider };
