import type { AuthRenderingContext } from './renderingContext.ts';

export function renderApiAuthRoutes({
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
}: Pick<
	AuthRenderingContext,
	| 'plan'
	| 'cookie'
	| 'htmlAuth'
	| 'github'
	| 'oidc'
	| 'saml'
	| 'mfa'
	| 'verify'
	| 'bearerApi'
	| 'jsonCookieAccounts'
>) {
	const tokenLogin = plan.decisions.token
		? `
        "${plan.decisions.tokenLoginPath}": {
          POST: kernel.route(controller.loginWithToken, { identity: true, workspace: "account", openApi: { summary: "Issue an API token", body: accountRequestContracts.token, resource: issuedApiToken, responses: { 401: { description: "Additional authentication required" } } } }),
        },
        "/api/v1/auth/me": {
          GET: kernel.route(controller.showUser, { auth: "required", identity: true, workspace: "account", token: "identity", openApi: { summary: "Read the current account", resource: controller.accountProfile } }),
        },`
		: '';

	const accountLinkParameters = `[
    { in: "query" as const, name: "token", required: true, description: "Token from the issued link.", schema: { type: "string" } },${
			plan.decisions.rls
				? `
    { in: "query" as const, name: "workspace", required: true, description: "Workspace from the issued link.", schema: { type: "integer", minimum: 1 } },`
				: ''
		}
  ]`;

	const jsonRegister = `
        "/api/v1/auth/register": {
          POST: kernel.route(controller.register, { throttle: "register", identity: true, workspace: "account", openApi: { summary: "Register an account", body: accountRequestContracts.register, responses: { 201: { description: "Registration request accepted" } } } }),
        },`;

	const apiUser = bearerApi
		? `
        "/api/user": {
          GET: kernel.route(controller.showUser, { auth: "required", identity: true, workspace: "account", token: "identity", openApi: { summary: "Read the current account", resource: controller.accountProfile } }),
        },
        "/api/v1/auth/logout": {
          POST: kernel.route(controller.logoutBearer, { identity: true, workspace: "account", token: "identity" }),
        },`
		: '';

	const jsonPassword = `
        "/api/v1/auth/forgot-password": {
          POST: kernel.route(controller.forgotPassword, { identity: true, workspace: "account", openApi: { summary: "Request a password reset", body: accountRequestContracts.forgotPassword } }),
        },
        "/api/v1/auth/reset-password": {
          POST: kernel.route(controller.resetPassword, { signed: ${htmlAuth ? '["/reset-password"]' : 'true'}, identity: true, workspace: "account", openApi: {
            summary: "Complete a password reset",
            parameters: [...${accountLinkParameters}, { in: "query", name: "email", required: true, description: "Email from the issued link.", schema: { type: "string", format: "email" } }],
            requestBody: { required: true, content: { "application/json": {
              schema: { type: "object", properties: { password: { type: "string", minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_LENGTH } }, required: ["password"] },
            } } },
          } }),
        },`;

	const jsonVerify = verify
		? `
        "/api/v1/auth/verify-email": {
          POST: kernel.route(controller.verifyEmail, { signed: ${htmlAuth ? '["/email/verify"]' : 'true'}, identity: true, workspace: "account", openApi: { summary: "Verify the account email", parameters: ${accountLinkParameters} } }),
        },`
		: '';

	const sendVerification = verify
		? `
        "/api/v1/auth/verification-notification": {
          POST: kernel.route(controller.sendVerification, { auth: "required", identity: true, workspace: "account", token: "identity" }),
        },`
		: '';

	const confirmPassword =
		mfa && cookie
			? `
        "/api/v1/auth/confirm-password": {
          POST: kernel.route(controller.confirmPassword, { auth: "verified", identity: true, workspace: "account" }),
        },`
			: '';

	const mfaRoutes = mfa
		? `
        "/api/v1/auth/mfa": {
          GET: kernel.route(controller.showMfaSetup, { auth: "verified", identity: true, workspace: "account"${cookie ? '' : ', token: "identity"'} }),
          POST: kernel.route(controller.enrollMfa, { auth: "verified", ${cookie ? 'passwordConfirm: true, ' : ''}identity: true, workspace: "account"${cookie ? '' : ', token: "identity"'} }),
        },`
		: '';

	const manageMfa = mfa
		? `
        "/api/v1/auth/mfa/management": {
          POST: kernel.route(controller.manageMfa, { auth: "verified", identity: true, workspace: "account"${cookie ? '' : ', token: "identity"'} }),
        },`
		: '';

	const jsonAccountManagement =
		jsonCookieAccounts || (plan.decisions.token && (mfa || verify))
			? `${sendVerification}${confirmPassword}${mfaRoutes}${manageMfa}`
			: '';

	const changeCredentials = (['Email', 'Password'] as const)
		.map((credential) => {
			const lower = credential.toLowerCase();

			return `
        "/api/v1/auth/${lower}": {
          PATCH: kernel.route(controller.change${credential}, { auth: "required", identity: true, workspace: "account", token: "identity" }),
        },`;
		})
		.join('');

	const credentials = `
        "/api/v1/auth/credentials": {
          POST: kernel.route(controller.manageCredentials, { auth: "required", identity: true, workspace: "account"${cookie ? '' : ', token: "identity"'} }),
        },`;

	const csrfRoute = cookie
		? `
        "/api/v1/auth/csrf": {
          GET: kernel.route(controller.csrf, { openApi: { summary: "Fetch a browser CSRF token", resource: csrfResponse } }),
        },`
		: '';

	const sessionLogin = cookie
		? `
        "/api/v1/auth/login": {
          POST: kernel.route(controller.loginWithCookie, { identity: true, workspace: "account", openApi: { summary: "Sign in with a browser session", body: accountRequestContracts.login, responses: { 200: { description: "Session and refreshed CSRF cookies issued" }, 401: { description: "Additional authentication required" } } } }),
        },`
		: '';

	const sessionAccount =
		cookie && !bearerApi
			? `
        "/api/v1/auth/me": {
          GET: kernel.route(controller.showUser, { auth: "required", identity: true, workspace: "account", openApi: { summary: "Read the current account", resource: controller.accountProfile } }),
        },
        "/api/v1/auth/logout": {
          POST: kernel.route(controller.logoutCookie, { identity: true, workspace: "account" }),
        },`
			: '';

	const samlRoutes = saml
		? `
        "/auth/saml": {
          GET: kernel.route(sso.startSaml),
        },
        "/auth/saml/metadata": {
          GET: kernel.route(sso.samlMetadata),
        },
        "/auth/saml/acs": {
          POST: kernel.route(sso.completeSaml, { identity: true, csrf: "exempt" }),
        },`
		: '';

	const githubRoutes =
		htmlAuth && github
			? `
        "/auth/github": {
          GET: kernel.route(sso.startGitHub),
        },
        "/auth/github/callback": {
          GET: kernel.route(sso.completeGitHub, { identity: true }),
        },`
			: '';

	const oidcRoutes =
		htmlAuth && oidc
			? `
        "/auth/oidc": {
          GET: kernel.route(sso.startOidc),
        },
        "/auth/oidc/callback": {
          GET: kernel.route(sso.completeOidc, { identity: true }),
        },`
			: '';

	const workspaceRoutes = plan.decisions.rls
		? `
        "/api/v1/workspace/memberships": {
          POST: kernel.route(controller.changeWorkspaceMember, { auth: "verified", ability: "workspace:manage" }),
        },
        "/api/v1/auth/workspace-invitation": {
          POST: kernel.route(controller.acceptWorkspaceInvitation, { auth: "verified", identity: true, workspace: "account", token: "identity" }),
        },`
		: '';

	const routes = `
export function authApiRoutes(context: ModuleRouteContext): AppRouteDeclarations {
  const { kernel, dependencies } = context;

  const authServices = dependencies.container.resolve(STARTER_AUTH_SERVICES);

  const controller = new AuthController(authServices);${
		saml || (htmlAuth && (github || oidc))
			? `

  const sso = new SingleSignOnController(authServices);`
			: ''
	}

  return {${csrfRoute}${credentials}${changeCredentials}${samlRoutes}${githubRoutes}${oidcRoutes}${sessionLogin}${sessionAccount}${tokenLogin}${jsonRegister}${apiUser}${jsonPassword}${jsonVerify}${jsonAccountManagement}${workspaceRoutes}
  };
}`;

	return routes.replace(/^ {4}/gm, '');
}
