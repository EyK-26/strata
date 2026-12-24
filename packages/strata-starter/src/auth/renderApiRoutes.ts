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
          POST: kernel.route(controller.loginWithToken, { identity: true, openApi: { summary: "Issue an API token", body: accountRequestContracts.token, resource: issuedApiToken, responses: { 401: { description: "Additional authentication required" }, 403: { description: "Active workspace membership required" }, 429: { description: "Too many authentication attempts" } } } }),
        },
        "/api/v1/auth/me": {
          GET: kernel.route(controller.showUser, { auth: "required", identity: true, token: "identity", openApi: { summary: "Read the current account", resource: controller.accountProfile } }),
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
          POST: kernel.route(controller.register, { throttle: "register", identity: true, openApi: { summary: "Register an account", body: accountRequestContracts.register, resource: accountOkResponse, status: 201, responses: { 201: { description: "Registration request accepted" }, 404: { description: "Password registration is unavailable" } } } }),
        },`;

	const apiUser = bearerApi
		? `
        "/api/user": {
          GET: kernel.route(controller.showUser, { auth: "required", identity: true, token: "identity", openApi: { summary: "Read the current account", resource: controller.accountProfile } }),
        },
        "/api/v1/auth/logout": {
          POST: kernel.route(controller.logoutBearer, { identity: true, token: "identity", openApi: { summary: "Sign out the current credential", resource: accountOkResponse } }),
        },`
		: '';

	const jsonPassword = `
        "/api/v1/auth/forgot-password": {
          POST: kernel.route(controller.forgotPassword, { identity: true, openApi: { summary: "Request a password reset", body: accountRequestContracts.forgotPassword, resource: accountOkResponse, responses: { 429: { description: "Too many recovery attempts" } } } }),
        },
        "/api/v1/auth/reset-password": {
          POST: kernel.route(controller.resetPassword, { signed: ${htmlAuth ? '["/reset-password"]' : 'true'}, identity: true, openApi: {
            summary: "Complete a password reset",
            parameters: [...${accountLinkParameters}, { in: "query", name: "email", required: true, description: "Email from the issued link.", schema: { type: "string", format: "email" } }],
            body: accountRequestContracts.resetPassword,
            resource: accountOkResponse,
            responses: { 403: { description: "Invalid or expired reset link" }, 429: { description: "Too many recovery attempts" } },
          } }),
        },`;

	const jsonVerify = verify
		? `
        "/api/v1/auth/verify-email": {
          POST: kernel.route(controller.verifyEmail, { signed: ${htmlAuth ? '["/email/verify"]' : 'true'}, identity: true, openApi: { summary: "Verify the account email", parameters: ${accountLinkParameters}, resource: accountOkResponse, responses: { 403: { description: "Invalid or expired verification link" } } } }),
        },`
		: '';

	const sendVerification = verify
		? `
        "/api/v1/auth/verification-notification": {
          POST: kernel.route(controller.sendVerification, { auth: "required", identity: true, token: "identity", openApi: { summary: "Request another verification link", resource: accountOkResponse, responses: { 429: { description: "Too many verification requests" }, 503: { description: "Mail delivery unavailable" } } } }),
        },`
		: '';

	// A cookie app with bearer authentication can also admit HTTP Basic on its account routes,
	// which refuse API tokens: a Basic client confirms with the header, a browser with a cookie.
	const basicBesideCookie = cookie && bearerApi;

	const confirmationHeader = `[{ in: "header" as const, name: "X-Password-Confirmation", required: ${!cookie}, description: "Proof from POST /api/v1/auth/confirm-password.${cookie ? ' HTTP Basic clients only; a browser sends its cookie.' : ''}", schema: { type: "string" } }]`;

	const confirmationParameters =
		!cookie || basicBesideCookie ? ` parameters: ${confirmationHeader},` : '';

	const setCookieHeader = 'headers: { "Set-Cookie": { schema: { type: "string" } } }';

	const proofSchema =
		'{ type: "object", required: ["confirmation", "expiresAt"], properties: { confirmation: { type: "string" }, expiresAt: { type: "string", format: "date-time" } } }';

	let confirmationResponse = `{ description: "Proof to send as X-Password-Confirmation", content: { "application/json": { schema: ${proofSchema} } } }`;

	if (basicBesideCookie) {
		confirmationResponse = `{ description: "Browser session: a confirmation cookie. HTTP Basic: a proof to send as X-Password-Confirmation.", ${setCookieHeader}, content: { "application/json": { schema: { oneOf: [{ type: "object", required: ["ok"], properties: { ok: { const: true } }, additionalProperties: false }, ${proofSchema}] } } } }`;
	} else if (cookie) {
		confirmationResponse = `{ description: "Password confirmation recorded", ${setCookieHeader} }`;
	}

	const confirmPassword = mfa
		? `
        "/api/v1/auth/confirm-password": {
          POST: kernel.route(controller.confirmPassword, { auth: "verified", identity: true${cookie ? '' : ', token: "identity"'}, openApi: {
            summary: "Confirm the current account password", body: controller.requestContracts.confirmPassword,${cookie && !bearerApi ? ' resource: accountOkResponse,' : ''}
            responses: { 200: ${confirmationResponse}, 409: { description: "Account changed" }, 429: { description: "Too many confirmation attempts" } },
          } }),
        },`
		: '';

	const mfaRoutes = mfa
		? `
        "/api/v1/auth/mfa": {
          GET: kernel.route(controller.showMfaSetup, { auth: "verified", passwordConfirm: true, identity: true${cookie ? '' : ', token: "identity"'}, openApi: {
            summary: "Read authenticator setup",${confirmationParameters} responses: { 200: { description: "Authenticator state and enrollment proposal", content: { "application/json": { schema: {
              type: "object", required: ["mfaEnabled", "recoveryCodesRemaining", "secret", "otpauth", "setupToken"],
              properties: { mfaEnabled: { type: "boolean" }, recoveryCodesRemaining: { type: "integer", minimum: 0 }, secret: { type: "string" }, otpauth: { type: "string" }, setupToken: { type: "string" } },
            } } } }, 409: { description: "Enrollment is unavailable to this account (mfa_enrollment_unavailable)" } },
          } }),
          POST: kernel.route(controller.enrollMfa, { auth: "verified", passwordConfirm: true, identity: true${cookie ? '' : ', token: "identity"'}, openApi: {
            summary: "Enroll an authenticator", body: controller.requestContracts.enrollMfa,${confirmationParameters}
            responses: {
              200: { description: "Recovery codes and a replacement credential",${cookie ? ' headers: { "Set-Cookie": { schema: { type: "string" } } },' : ''} content: { "application/json": { schema: {
                type: "object", required: ["recoveryCodes"${cookie ? '' : ', "token", "expires_at"'}],
                properties: { recoveryCodes: { type: "array", items: { type: "string" } }${cookie ? '' : ', token: { type: "string" }, expires_at: { type: "string", format: "date-time" }'} },
              } } } },
              409: { description: "An authenticator is already enrolled, the account changed or enrollment is unavailable to it (mfa_enrollment_unavailable)" },
              429: { description: "Too many enrollment attempts" },
            },
          } }),
        },`
		: '';

	const manageMfa = mfa
		? `
        "/api/v1/auth/mfa/management": {
          POST: kernel.route(controller.manageMfa, { auth: "verified", identity: true${cookie ? '' : ', token: "identity"'}, openApi: {
            summary: "Regenerate recovery codes or disable the authenticator", body: controller.requestContracts.manageMfa,
            responses: {
              200: { description: "Updated MFA configuration", content: { "application/json": { schema: {
                type: "object", required: ["recoveryCodes"], properties: { recoveryCodes: { type: "array", items: { type: "string" } } },
              } } } },
              409: { description: "Account changed" }, 423: { description: "Confirmation required" }, 429: { description: "Too many confirmation attempts" },
            },
          } }),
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
          PATCH: kernel.route(controller.change${credential}, { auth: "required", identity: true, token: "identity", openApi: {
            summary: "Change the account ${lower}", body: controller.requestContracts.change${credential}, resource: accountOkResponse,
            responses: { 403: { description: "Could not confirm the current password" }, 409: { description: "${credential === 'Email' ? 'Email address already in use or the account changed' : 'Account changed'}" }, 429: { description: "Too many confirmation attempts" } },
          } }),
        },`;
		})
		.join('');

	const credentials = `
        "/api/v1/auth/credentials": {
          POST: kernel.route(controller.manageCredentials, { auth: "required", identity: true${cookie ? '' : ', token: "identity"'}, openApi: {
            summary: "List or revoke account credentials", body: controller.requestContracts.credentials,
            credentialSources: [${cookie ? '"session"' : '"bearer"'}],
            responses: {
              200: { description: "Available devices and API tokens", content: { "application/json": { schema: {
                type: "object", properties: {
                  ${cookie ? 'devices: { type: "array", items: { type: "object" } },' : ''}
                  ${plan.decisions.token ? 'tokens: { type: "array", items: { type: "object" } },' : ''}
                },
              } } } },
              403: { description: "Unsupported credential or password confirmation required" },
              429: { description: "Too many confirmation attempts" },
            },
          } }),
        },`;

	const csrfRoute = cookie
		? `
        "/api/v1/auth/csrf": {
          GET: kernel.route(controller.csrf, { identity: true, openApi: { summary: "Fetch a browser CSRF token", resource: csrfResponse } }),
        },`
		: '';

	const sessionLogin = cookie
		? `
        "/api/v1/auth/login": {
          POST: kernel.route(controller.loginWithCookie, { identity: true, openApi: { summary: "Sign in with a browser session", body: accountRequestContracts.login, resource: accountOkResponse, responses: { 200: { description: "Session and refreshed CSRF cookies issued", headers: { "Set-Cookie": { schema: { type: "string" } } } }, 401: { description: "Additional authentication required" }, 429: { description: "Too many authentication attempts" } } } }),
        },`
		: '';

	const sessionAccount =
		cookie && !bearerApi
			? `
        "/api/v1/auth/me": {
          GET: kernel.route(controller.showUser, { auth: "required", identity: true, openApi: { summary: "Read the current account", resource: controller.accountProfile } }),
        },
        "/api/v1/auth/logout": {
          POST: kernel.route(controller.logoutCookie, { identity: true, openApi: { summary: "Sign out the browser session", resource: accountOkResponse, responses: { 200: { description: "Session signed out", headers: { "Set-Cookie": { schema: { type: "string" } } } } } } }),
        },`
			: '';

	const redirectResponse =
		'{ 302: { description: "Redirect to the identity provider", headers: { Location: { schema: { type: "string", format: "uri" } }, "Set-Cookie": { schema: { type: "string" } } } }, 404: { description: "Provider unavailable for this account" } }';

	const callbackResponses =
		'{ 302: { description: "Sign-in completed", headers: { Location: { schema: { type: "string" } }, "Set-Cookie": { schema: { type: "string" } } } }, 400: { description: "Invalid provider response" }, 403: { description: "Invalid state or account denied" }, 404: { description: "Provider unavailable for this account" } }';

	const oauthParameters =
		'[{ name: "code", in: "query", required: true, schema: { type: "string" } }, { name: "state", in: "query", required: true, schema: { type: "string" } }]';

	const samlPostSchema =
		'{ type: "object", properties: { SAMLResponse: { type: "string" }, RelayState: { type: "string" } }, required: ["SAMLResponse", "RelayState"] }';

	const samlRoutes = saml
		? `
        "/auth/saml": {
          GET: kernel.route(sso.startSaml, { identity: true, openApi: { summary: "Start SAML sign-in", responses: { ...${redirectResponse}, 503: { description: "SAML sign-in unavailable" } } } }),
        },
        "/auth/saml/metadata": {
          GET: kernel.route(sso.samlMetadata, { openApi: { summary: "Read SAML service provider metadata", responses: { 200: { description: "Service provider metadata", content: { "application/samlmetadata+xml": { schema: { type: "string" } } } }, 404: { description: "Provider unavailable" } } } }),
        },
        "/auth/saml/acs": {
          POST: kernel.route(sso.completeSaml, { identity: true, csrf: "exempt", openApi: {
            summary: "Complete SAML sign-in",
            description: "The browser must retain the state cookie issued when sign-in started.",
            requestBody: {
              required: true,
              content: {
                "application/x-www-form-urlencoded": { schema: ${samlPostSchema} },
                "multipart/form-data": { schema: ${samlPostSchema} },
              },
            },
            responses: ${callbackResponses},
          } }),
        },`
		: '';

	const githubRoutes =
		htmlAuth && github
			? `
        "/auth/github": {
          GET: kernel.route(sso.startGitHub, { identity: true, openApi: { summary: "Start GitHub sign-in", responses: ${redirectResponse} } }),
        },
        "/auth/github/callback": {
          GET: kernel.route(sso.completeGitHub, { identity: true, openApi: { summary: "Complete GitHub sign-in", description: "Retain the state cookie issued when sign-in started.", parameters: ${oauthParameters}, responses: ${callbackResponses} } }),
        },`
			: '';

	const oidcRoutes =
		htmlAuth && oidc
			? `
        "/auth/oidc": {
          GET: kernel.route(sso.startOidc, { identity: true, openApi: { summary: "Start OIDC sign-in", responses: { ...${redirectResponse}, 503: { description: "OIDC sign-in unavailable" } } } }),
        },
        "/auth/oidc/callback": {
          GET: kernel.route(sso.completeOidc, { identity: true, openApi: { summary: "Complete OIDC sign-in", description: "Retain the state cookie issued when sign-in started. The provider sends code on success and error on failure.", parameters: [...${oauthParameters}.map(parameter => ({ ...parameter, in: "query" as const, required: parameter.name === "state" })), { name: "error", in: "query", schema: { type: "string" } }], responses: ${callbackResponses} } }),
        },`
			: '';

	const workspaceRoutes = plan.decisions.rls
		? `
        "/api/v1/workspace/invitations": {
          GET: kernel.route(controller.listWorkspaceInvitations, { auth: "verified", ability: "workspace:manage", openApi: { summary: "List pending workspace invitations", responses: { 200: { description: "Invitations that can still be accepted", content: { "application/json": { schema: { type: "object", properties: { invitations: { type: "array", items: { type: "object", properties: { id: { type: "string", format: "uuid" }, email: { type: ["string", "null"], format: "email", description: "Null when the current keys cannot read the address." }, role: { type: "string", enum: ["admin", "member"] }, invitedAt: { type: "string", format: "date-time" }, expiresAt: { type: "string", format: "date-time" } }, required: ["id", "email", "role", "invitedAt", "expiresAt"] } } }, required: ["invitations"] } } } } } } }),
        },
        "/api/v1/workspace/memberships": {
          POST: kernel.route(controller.changeWorkspaceMember, { auth: "verified", ability: "workspace:manage", openApi: { summary: "Change a workspace membership", body: controller.requestContracts.changeWorkspaceMember, resource: accountOkResponse, responses: { 202: { description: "Invitation recorded, whether or not the email has an account" }, 404: { description: "No applicable membership change" }, 429: { description: "Too many invitations for this workspace" } } } }),
        },
        "/api/v1/auth/workspace-invitation": {
          POST: kernel.route(controller.acceptWorkspaceInvitation, { auth: "verified", identity: true, token: "identity", openApi: { summary: "Accept a workspace invitation", resource: accountOkResponse, responses: { 404: { description: "No pending invitation" } } } }),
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
