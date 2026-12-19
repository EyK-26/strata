import { type ControllerActions, renderAction } from '../controllerActions.ts';

import type { AuthRenderingContext } from './renderingContext.ts';

/** Module-level response mappers the API controller shares between its actions. */
export function renderApiResponseMappers({
	plan,
	cookie,
	github,
	oidc,
	saml,
}: Pick<AuthRenderingContext, 'plan' | 'cookie' | 'github' | 'oidc' | 'saml'>): string {
	const login = cookie || plan.decisions.token;

	const sso = saml || github || oidc;

	return `${
		login
			? `
${
	plan.decisions.rls
		? `
const workspaceProfile = defineJsonResource<EstablishedRequest>()({
  id: { schema: { type: "integer", minimum: 1 }, read: ({ tenant }) => tenant.id },
  slug: { schema: { type: "string" }, read: ({ tenant }) => tenant.slug },
  role: { schema: { type: ["string", "null"] }, read: (request) => request.workspaceMembershipRole ?? null },
  effectiveRole: { schema: { type: ["string", "null"] }, read: (request) => request.memberships[0]?.role ?? null },
});
`
		: ''
}
export const accountProfile = defineJsonResource<{
  record: AuthUserRecord;
  user: AuthUser;
  established: EstablishedRequest;
}>()({
  id: { schema: { type: "integer", minimum: 1 }, read: ({ record }) => record.id },
  name: { schema: { type: ["string", "null"] }, read: ({ record }) => record.name ?? record.email ?? null },
  email: { schema: { type: ["string", "null"], format: "email" }, read: ({ record }) => record.email ?? null },
  platformRole: { schema: { type: "string" }, read: ({ record }) => record.role },
  abilities: { schema: { type: "array", items: { type: "string" } }, read: ({ user }) => [...(user.abilities ?? [])] },${
		plan.decisions.rls
			? `
  workspace: { schema: workspaceProfile.schema, read: ({ established }) => workspaceProfile(established) },`
			: ''
	}
});
`
			: ''
	}${
		cookie
			? `
export const csrfResponse = defineJsonResource<string>()({
  token: { schema: { type: "string" }, read: (token) => token },
});
`
			: ''
	}${
		plan.decisions.token
			? `
export const issuedApiToken = defineJsonResource<{ token: string; expiresAt: Date }>()({
  token: { schema: { type: "string" }, read: (outcome) => outcome.token },
  expires_at: { schema: { type: "string", format: "date-time" }, read: (outcome) => outcome.expiresAt.toISOString() },
});
`
			: ''
	}${
		login
			? `
function loginDenied(error: PasswordLoginDenial["error"]): Response {
  if (error === "invalid_credentials") {
    return privateJsonResponse({ error: "Invalid credentials" }, { status: 422 });
  }

  return privateJsonResponse({ error }, { status: error === "mfa_required" ? 401 : 422 });
}
`
			: ''
	}${
		sso
			? `
function ssoLoginResponse(outcome: SsoLoginOutcome, label: string, request?: Request): Response {
  const failure = (status: number, error: string) => request ? enterpriseFailureResponse(request, status, error) : privateJsonResponse({ error }, { status });

  switch (outcome.status) {
    case "not-provisioned":
      return failure(403, \`\${label} user is not provisioned.\`);
    case "unavailable":
      return failure(500, \`Could not complete \${label} login.\`);
    case "denied":
      return failure(403, "Account unavailable.");
    default:
      return outcome.response;
  }
}
`
			: ''
	}`;
}

export function renderApiAuthRoutes(
	{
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
	>,
	actions?: ControllerActions,
) {
	const showUser = (name: string) =>
		renderAction(
			actions,
			name,
			`async (request, _ports) => {
            const user = await _ports.auth.requireUser(request);

            const record = await authServices.accounts.directory(_ports).findByIdOrThrow(Number(user.id));

            return privateJsonResponse(accountProfile({ record, user, established: _ports.established }));
          }`,
		);

	const tokenLogin = plan.decisions.token
		? `
        "${plan.decisions.tokenLoginPath}": {
          POST: kernel.route(${renderAction(
						actions,
						'loginWithToken',
						`async (request, _ports) => {
            const credentials = await parseJsonBody(request, parseTokenCredentials);

            const outcome = await authServices.workflows.issueToken(_ports, request, credentials);

            if (outcome.status === "refused") {
              return outcome.response;
            }

            if (outcome.status === "denied") {
              return loginDenied(outcome.error);
            }

            if (outcome.status === "membership-required") {
              return privateJsonResponse({ error: "Active workspace membership required." }, { status: 403 });
            }

            return privateJsonResponse(issuedApiToken(outcome));
          }`,
					)}, { identity: true, workspace: "account", openApi: { summary: "Issue an API token", body: accountRequestContracts.token, resource: issuedApiToken, responses: { 401: { description: "Additional authentication required" } } } }),
        },
        "/api/v1/auth/me": {
          GET: kernel.route(${showUser('showTokenUser')}, { auth: "required", identity: true, workspace: "account", token: "identity", openApi: { summary: "Read the current account", resource: accountProfile } }),
        },`
		: '';

	const verificationLink = htmlAuth ? '/email/verify' : '/api/v1/auth/verify-email';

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
          POST: kernel.route(${renderAction(
						actions,
						'register',
						`async (request, _ports) => {
            if (!authServices.config.registrationEnabled) {
              return privateJsonResponse({ error: "Not found" }, { status: 404 });
            }

            const { name, email, password } = await parseJsonBody(request, parseRegisterCredentials);

            // The response is the same whether or not the email was taken.
            await authServices.workflows.register(_ports, { name, email, password }${verify ? `, { verificationLink: "${verificationLink}" }` : ''});

            return privateJsonResponse({ ok: true }, { status: 201 });
          }`,
					)}, { throttle: "register", identity: true, workspace: "account", openApi: { summary: "Register an account", body: accountRequestContracts.register, responses: { 201: { description: "Registration request accepted" } } } }),
        },`;

	const apiUser = bearerApi
		? `
        "/api/user": {
          GET: kernel.route(${showUser('showUser')}, { auth: "required", identity: true, workspace: "account", token: "identity", openApi: { summary: "Read the current account", resource: accountProfile } }),
        },
        "/api/v1/auth/logout": {
          POST: kernel.route(${renderAction(
						actions,
						'logoutBearer',
						`async (request, _ports) => {
            const { user, credentialSource } = await _ports.auth.resolveWithSource(request);

            if (credentialSource === "bearer") {
              await authServices.workflows.revokeBearerToken(_ports, user);
            }

            const payload = privateJsonResponse({ ok: true });
${
	cookie
		? `
            if (credentialSource === "session") {
              payload.headers.append("set-cookie", await authServices.workflows.signOut(_ports, request));
              authServices.workflows.rotateBrowserCsrf(payload);
            }
`
		: ''
}
            return payload;
          }`,
					)}, { identity: true, workspace: "account", token: "identity" }),
        },`
		: '';

	const jsonPassword = `
        "/api/v1/auth/forgot-password": {
          POST: kernel.route(${renderAction(
						actions,
						'forgotPassword',
						`async (request, _ports) => {
            const email = await parseJsonBody(request, parseForgotPasswordEmail);

            const outcome = await authServices.workflows.requestPasswordReset(_ports, request, email, { link: "${htmlAuth ? '/reset-password' : '/api/v1/auth/reset-password'}" });

            return outcome.status === "refused" ? outcome.response : privateJsonResponse({ ok: true });
          }`,
					)}, { identity: true, workspace: "account", openApi: { summary: "Request a password reset", body: accountRequestContracts.forgotPassword } }),
        },
        "/api/v1/auth/reset-password": {
          POST: kernel.route(${renderAction(
						actions,
						'resetPassword',
						`async (request, _ports) => {
            const body = await parseJsonBody(request, (payload) => payload);

            const password = typeof body === "object" && body !== null && "password" in body ? body.password : undefined;

            const outcome = await authServices.workflows.resetPassword(_ports, request, { email: new URL(request.url).searchParams.get("email"), password });

            if (outcome.status === "refused") {
              return outcome.response;
            }

            if (outcome.status === "invalid") {
              return privateJsonResponse({ error: "Invalid or expired reset link." }, { status: 403 });
            }

            if (outcome.status === "invalid-password") {
              return privateJsonResponse({ error: "Use a password between 8 and 1024 characters." }, { status: 422 });
            }

            return privateJsonResponse({ ok: true });
          }`,
					)}, { signed: ${htmlAuth ? '["/reset-password"]' : 'true'}, identity: true, workspace: "account", openApi: {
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
          POST: kernel.route(${renderAction(
						actions,
						'verifyEmail',
						`async (request, _ports) => {
            const outcome = await authServices.workflows.verifyEmail(_ports, request);

            if (outcome.status === "invalid") {
              return privateJsonResponse({ error: "Invalid or expired verification link." }, { status: 403 });
            }

            return privateJsonResponse({ ok: true });
          }`,
					)}, { signed: ${htmlAuth ? '["/email/verify"]' : 'true'}, identity: true, workspace: "account", openApi: { summary: "Verify the account email", parameters: ${accountLinkParameters} } }),
        },`
		: '';

	const sendVerification = verify
		? `
        "/api/v1/auth/verification-notification": {
          POST: kernel.route(${renderAction(
						actions,
						'sendVerification',
						`async (request, _ports) => {
            const user = await _ports.auth.requireUser(request);

            const outcome = await authServices.workflows.sendVerification(_ports, request, user, { link: "${verificationLink}" });

            return outcome.status === "refused" ? outcome.response : privateJsonResponse({ ok: true });
          }`,
					)}, { auth: "required", identity: true, workspace: "account", token: "identity" }),
        },`
		: '';

	const confirmPassword =
		mfa && cookie
			? `
        "/api/v1/auth/confirm-password": {
          POST: kernel.route(${renderAction(
						actions,
						'confirmPassword',
						`async (request, _ports) => {
            const user = await _ports.auth.requireUser(request);

            const { password } = await parseJsonBody(request, (payload) => validateObject(payload, { password: [required(), stringRule()] }));

            const outcome = await authServices.workflows.confirmPassword(_ports, request, user, String(password));

            switch (outcome.status) {
              case "refused":
                return outcome.response;
              case "changed":
                throw new ConflictError("Account changed. Sign in again.");
              case "incorrect":
                return privateJsonResponse({ error: "That password is not correct." }, { status: 422 });
            }

            const response = privateJsonResponse({ ok: true });

            response.headers.append("set-cookie", outcome.setCookie);

            return response;
          }`,
					)}, { auth: "verified", identity: true, workspace: "account"${cookie ? '' : ', token: "identity"'} }),
        },`
			: '';

	const mfaRoutes = mfa
		? `
        "/api/v1/auth/mfa": {
          GET: kernel.route(${renderAction(
						actions,
						'showMfaSetup',
						`async (request, _ports) => {
            const user = await _ports.auth.requireUser(request);

            return privateJsonResponse(await authServices.workflows.beginMfaEnrollment(_ports, user));
          }`,
					)}, { auth: "verified", identity: true, workspace: "account"${cookie ? '' : ', token: "identity"'} }),
          POST: kernel.route(${renderAction(
						actions,
						'enrollMfa',
						`async (request, _ports) => {
            const user = await _ports.auth.requireUser(request);

            const fields = await parseJsonBody(request, (payload) => validateObject(payload, { secret: [required(), stringRule()], proof: [required(), stringRule()], code: [required(), stringRule()]${cookie ? '' : ', password: [required(), stringRule()]'} }));

            const outcome = await authServices.workflows.enrollMfa(_ports, request, user, { secret: String(fields.secret), proof: String(fields.proof), code: String(fields.code)${cookie ? '' : ', password: String(fields.password)'} });

            switch (outcome.status) {
              case "refused":
                return outcome.response;
              case "unconfirmed":
                return privateJsonResponse({ error: "Confirm your password." }, { status: 403 });
              case "already-enrolled":
                return privateJsonResponse({ error: "An authenticator is already enrolled." }, { status: 409 });
              case "invalid-code":
                return privateJsonResponse({ error: "Could not confirm that code or setup proposal." }, { status: 422 });
              case "enrolled": {
                const response = privateJsonResponse({
                  recoveryCodes: outcome.recoveryCodes,
                  ...(outcome.token ? { token: outcome.token, expires_at: outcome.expiresAt?.toISOString() } : {}),
                });

                if (outcome.setCookie) {
                  response.headers.append("set-cookie", outcome.setCookie);
                  authServices.workflows.rotateBrowserCsrf(response);
                }

                return response;
              }
            }
          }`,
					)}, { auth: "verified", ${cookie ? 'passwordConfirm: true, ' : ''}identity: true, workspace: "account"${cookie ? '' : ', token: "identity"'} }),
        },`
		: '';

	const manageMfa = mfa
		? `
        "/api/v1/auth/mfa/management": {
          POST: kernel.route(${renderAction(
						actions,
						'manageMfa',
						`async (request, _ports) => {
            const user = await _ports.auth.requireUser(request);

            const fields = await parseJsonBody(request, (payload) => validateObject(payload, {
              action: [required(), stringRule()],
              code: [required(), stringRule()],${cookie ? '' : '\n              password: [required(), stringRule()],'}
            }));

            if (fields.action !== "regenerate" && fields.action !== "disable") {
              return privateJsonResponse({ error: "Invalid MFA action." }, { status: 422 });
            }

            const result = await authServices.workflows.manageMfa(_ports, request, user, {
              action: fields.action,
              code: String(fields.code),${cookie ? '' : '\n              password: String(fields.password),'}
            });

            switch (result.status) {
              case "refused": return result.response;
              case "unconfirmed": return privateJsonResponse({ error: "Confirmation required." }, { status: 423 });
              case "invalid-code": return privateJsonResponse({ error: "Could not confirm that code." }, { status: 422 });
              case "required": return privateJsonResponse({ error: "Administrator MFA is required." }, { status: 403 });
              case "changed": return privateJsonResponse({ recoveryCodes: result.recoveryCodes });
            }
          }`,
					)}, { auth: "verified", identity: true, workspace: "account"${cookie ? '' : ', token: "identity"'} }),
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
          PATCH: kernel.route(${renderAction(
						actions,
						`change${credential}`,
						`async (request, _ports) => {
            const user = await _ports.auth.requireUser(request);

            const fields = await parseJsonBody(request, (payload) => validateObject(payload, {
              current_password: [required(), stringRule()],
              ${lower}: [required(), stringRule()],
            }));

            const outcome = await authServices.workflows.change${credential}(_ports, request, user, {
              currentPassword: String(fields.current_password),
              new${credential}: String(fields.${lower}),${credential === 'Email' && verify ? ` verificationLink: "${verificationLink}",` : ''}
            });

            if (outcome.status === "refused") {
              return outcome.response;
            }

            if (outcome.status === "unconfirmed") {
              return privateJsonResponse({ error: "Could not confirm your password." }, { status: 403 });
            }
${
	credential === 'Email'
		? `
            if (outcome.status === "duplicate") {
              return privateJsonResponse({ error: "The address is already in use." }, { status: 409 });
            }
`
		: ''
}
            return privateJsonResponse({ ok: true });
          }`,
					)}, { auth: "required", identity: true, workspace: "account", token: "identity" }),
        },`;
		})
		.join('');

	const credentials = `
        "/api/v1/auth/credentials": {
          POST: kernel.route(${renderAction(
						actions,
						'manageCredentials',
						`async (request, _ports) => {
            const { user, credentialSource } = await _ports.auth.resolveWithSource(request);

            if (!user || ${cookie ? 'credentialSource !== "session"' : 'credentialSource !== "bearer" || user.tokenId === undefined'}) {
              return privateJsonResponse({ error: "Unsupported credential." }, { status: 403 });
            }

            const command = await parseJsonBody(request, ${cookie ? '(payload) => parseCredentialManagement(payload, true)' : 'parseCredentialManagement'});

            const outcome = await authServices.workflows.manageCredentials(_ports, request, user, command);

            if (outcome.status === "refused") {
              return outcome.response;
            }

            if (outcome.status === "unconfirmed") {
              return privateJsonResponse({ error: "Confirm your password." }, { status: 403 });
            }

            return privateJsonResponse({ devices: outcome.devices, tokens: outcome.tokens });
          }`,
					)}, { auth: "required", identity: true, workspace: "account"${cookie ? '' : ', token: "identity"'} }),
        },`;

	const csrfRoute = cookie
		? `
        "/api/v1/auth/csrf": {
          GET: kernel.route(${renderAction(
						actions,
						'csrf',
						`async (request, _ports) => {
            return privateJsonResponse(csrfResponse(resolveCsrfTokenForRequest(request, authServices.csrf)));
          }`,
					)}, { openApi: { summary: "Fetch a browser CSRF token", resource: csrfResponse } }),
        },`
		: '';

	const sessionLogin = cookie
		? `
        "/api/v1/auth/login": {
          POST: kernel.route(${renderAction(
						actions,
						'loginWithCookie',
						`async (request, _ports) => {
            const credentials = await parseJsonBody(request, parseLoginCredentials);

            const outcome = await authServices.workflows.signIn(_ports, request, credentials);

            if (outcome.status === "refused") {
              return outcome.response;
            }

            if (outcome.status === "denied") {
              return loginDenied(outcome.error);
            }

            const payload = privateJsonResponse({ ok: true });

            payload.headers.append("set-cookie", outcome.setCookie);

            return authServices.workflows.rotateBrowserCsrf(payload);
          }`,
					)}, { identity: true, workspace: "account", openApi: { summary: "Sign in with a browser session", body: accountRequestContracts.login, responses: { 200: { description: "Session and refreshed CSRF cookies issued" }, 401: { description: "Additional authentication required" } } } }),
        },`
		: '';

	const sessionAccount =
		cookie && !bearerApi
			? `
        "/api/v1/auth/me": {
          GET: kernel.route(${showUser('showCookieUser')}, { auth: "required", identity: true, workspace: "account", openApi: { summary: "Read the current account", resource: accountProfile } }),
        },
        "/api/v1/auth/logout": {
          POST: kernel.route(${renderAction(
						actions,
						'logoutCookie',
						`async (request, _ports) => {
            const payload = privateJsonResponse({ ok: true });

            payload.headers.append("set-cookie", await authServices.workflows.signOut(_ports, request));

            return authServices.workflows.rotateBrowserCsrf(payload);
          }`,
					)}, { identity: true, workspace: "account" }),
        },`
			: '';

	const samlRoutes = saml
		? `
        "/auth/saml": {
          GET: kernel.route(${renderAction(
						actions,
						'startSaml',
						`async (request, _ports) => {
            if (!authServices.config.samlEnabled || !authServices.config.enterpriseLoginAllowed(request, _ports.established.tenant.id, "saml")) {
              return new Response("Not found", { status: 404 });
            }

            const issued = createSamlStateCookie(authServices.config.oauth);
            try {
              const url = await authServices.saml(_ports).authorizationUrl(issued.state);
              return new Response(null, { status: 302, headers: { location: url, "set-cookie": issued.cookie, "cache-control": "no-store" } });
            } catch (error) {
              recordEnterpriseFailure(authServices.events, "saml", "start", error);
              return enterpriseFailureResponse(request, 503, "SAML sign-in is unavailable.");
            }
          }`,
					)}),
        },
        "/auth/saml/metadata": {
          GET: kernel.route(${renderAction(
						actions,
						'samlMetadata',
						`async (request, _ports) => {
            if (!authServices.config.samlEnabled || !authServices.config.enterpriseLoginAllowed(request, _ports.established.tenant.id, "saml")) {
              return new Response("Not found", { status: 404 });
            }
            const metadata = await authServices.saml(_ports).metadata();
            return new Response(metadata, { headers: { "content-type": "application/samlmetadata+xml" } });
          }`,
					)}),
        },
        "/auth/saml/acs": {
          POST: kernel.route(${renderAction(
						actions,
						'completeSaml',
						`async (request, _ports) => {
            if (!authServices.config.samlEnabled || !authServices.config.enterpriseLoginAllowed(request, _ports.established.tenant.id, "saml")) {
              return new Response("Not found", { status: 404 });
            }

            const form = await request.formData().catch(() => null);
            const samlResponse = form?.get("SAMLResponse");
            const relayState = form?.get("RelayState");
            if (typeof relayState !== "string" || !verifySamlState(request, relayState, authServices.config.oauth)) {
              recordEnterpriseFailure(authServices.events, "saml", "state");
              return enterpriseFailureResponse(request, 403, "Invalid SAML state.");
            }

            const withClearedState = (response: Response) => {
              const cleared = clearSamlStateCookie(relayState, authServices.config.oauth);
              if (cleared) response.headers.append("set-cookie", cleared);
              return response;
            };
            const profile = await authServices.saml(_ports).consumePost(typeof samlResponse === "string" ? samlResponse : "", relayState).catch((error: unknown) => {
              recordEnterpriseFailure(authServices.events, "saml", "response", error);

              return null;
            });
            if (!profile) {
              return withClearedState(enterpriseFailureResponse(request, 400, "Invalid SAML response."));
            }

            const login = ssoLoginResponse(await authServices.workflows.completeSsoLogin(_ports, request, profile, "saml"), "SAML", request);
            return withClearedState(login);
          }`,
					)}, { identity: true, csrf: "exempt" }),
        },`
		: '';

	const githubProvider = `new GitHubOAuthProvider({ clientId, clientSecret, redirectUri, production: authServices.config.github.production, userAgent: authServices.config.github.userAgent })`;

	const githubCredentials = `if (!authServices.config.oauthEnabled) {
              return new Response("Not found", { status: 404 });
            }

            const clientId = authServices.config.github.clientId;

            const clientSecret = authServices.config.github.clientSecret;

            if (!clientId || !clientSecret) {
              return new Response("Not found", { status: 404 });
            }`;

	const githubRoutes =
		htmlAuth && github
			? `
        "/auth/github": {
          GET: kernel.route(${renderAction(
						actions,
						'startGitHub',
						`async (_request, _ports) => {
            ${githubCredentials}

            const redirectUri = authServices.config.github.redirectUri;

            const issued = createOAuthState(authServices.config.oauth);

            const { url, codeVerifier } = ${githubProvider}.createAuthorization(issued.state);

            return new Response(null, {
              status: 302,
              headers: { location: url, "set-cookie": sealOAuthPkceCookie({ state: issued.state, codeVerifier }, authServices.config.oauth) },
            });
          }`,
					)}),
        },
        "/auth/github/callback": {
          GET: kernel.route(${renderAction(
						actions,
						'completeGitHub',
						`async (request, _ports) => {
            ${githubCredentials}

            const url = new URL(request.url);

            const code = url.searchParams.get("code");

            const state = url.searchParams.get("state");

            const pkce = readOAuthPkceCookie(request, state, authServices.config.oauth);

            if (!code || !verifySignedOAuthStateValue(state ?? "", authServices.config.oauth) || !pkce) {
              const denied = privateJsonResponse({ error: "Invalid GitHub OAuth state." }, { status: 403 });

              denied.headers.append("set-cookie", clearOAuthPkceCookie(authServices.config.oauth));

              return denied;
            }

            const redirectUri = authServices.config.github.redirectUri;

            const profile = await ${githubProvider}
              .exchangeCode(code, redirectUri, pkce)
              .catch(() => null);

            if (!profile) {
              const failed = privateJsonResponse({ error: "Invalid GitHub OAuth response." }, { status: 400 });

              failed.headers.append("set-cookie", clearOAuthPkceCookie(authServices.config.oauth));

              return failed;
            }

            const login = ssoLoginResponse(await authServices.workflows.completeSsoLogin(_ports, request, profile, "github"), "GitHub");

            login.headers.append("set-cookie", clearOAuthPkceCookie(authServices.config.oauth));

            return login;
          }`,
					)}, { identity: true }),
        },`
			: '';

	const oidcRoutes =
		htmlAuth && oidc
			? `
        "/auth/oidc": {
          GET: kernel.route(${renderAction(
						actions,
						'startOidc',
						`async (request, _ports) => {
            if (!authServices.config.oauthEnabled || !authServices.config.enterpriseLoginAllowed(request, _ports.established.tenant.id, "oidc")) {
              return new Response("Not found", { status: 404 });
            }

            // Built once per application: it keeps the IdP's discovery and JWKS cached.
            const provider = authServices.oidc;

            if (!provider) {
              return new Response("Not found", { status: 404 });
            }

            const issued = createOAuthState(authServices.config.oauth);

            const authorization = await provider.createAuthorization(issued.state).catch((error: unknown) => {
              recordEnterpriseFailure(authServices.events, "oidc", "start", error);

              return null;
            });

            if (!authorization) {
              return enterpriseFailureResponse(request, 503, "OIDC sign-in is unavailable.");
            }

            const { url, handshake } = authorization;

            const redirect = new Response(null, { status: 302, headers: { location: url } });

            redirect.headers.append(
              "set-cookie",
              sealOidcPkceCookie({ state: issued.state, nonce: handshake.nonce, codeVerifier: handshake.codeVerifier }, authServices.config.oauth),
            );

            return redirect;
          }`,
					)}),
        },
        "/auth/oidc/callback": {
          GET: kernel.route(${renderAction(
						actions,
						'completeOidc',
						`async (request, _ports) => {
            if (!authServices.config.oauthEnabled || !authServices.config.enterpriseLoginAllowed(request, _ports.established.tenant.id, "oidc")) {
              return new Response("Not found", { status: 404 });
            }

            const provider = authServices.oidc;

            if (!provider) {
              return new Response("Not found", { status: 404 });
            }

            const url = new URL(request.url);

            const code = url.searchParams.get("code");

            const state = url.searchParams.get("state");

            const pkce = readOidcPkceCookie(request, state, authServices.config.oauth);

            if (!verifySignedOAuthStateValue(state ?? "", authServices.config.oauth) || !pkce) {
              recordEnterpriseFailure(authServices.events, "oidc", "state");
              const denied = enterpriseFailureResponse(request, 403, "Invalid OIDC state.");

              denied.headers.append("set-cookie", clearOidcPkceCookie(authServices.config.oauth));

              return denied;
            }

            if (url.searchParams.has("error") || !code) {
              recordEnterpriseFailure(authServices.events, "oidc", url.searchParams.has("error") ? "cancel" : "response");
              const refused = enterpriseFailureResponse(request, 400, "OIDC sign-in did not complete.");

              refused.headers.append("set-cookie", clearOidcPkceCookie(authServices.config.oauth));

              return refused;
            }

            const redirectUri = authServices.config.oidc.redirectUri;

            const profile = await provider
              .exchangeCode(code, redirectUri, pkce)
              .catch((error: unknown) => {
                recordEnterpriseFailure(authServices.events, "oidc", "response", error);

                return null;
              });

            if (!profile) {
              const failed = enterpriseFailureResponse(request, 400, "Invalid OIDC response.");

              failed.headers.append("set-cookie", clearOidcPkceCookie(authServices.config.oauth));

              return failed;
            }

            const login = ssoLoginResponse(await authServices.workflows.completeSsoLogin(_ports, request, profile, "oidc"), "OIDC", request);

            login.headers.append("set-cookie", clearOidcPkceCookie(authServices.config.oauth));

            return login;
          }`,
					)}, { identity: true }),
        },`
			: '';

	const workspaceRoutes = plan.decisions.rls
		? `
        "/api/v1/workspace/memberships": {
          POST: kernel.route(${renderAction(
						actions,
						'changeWorkspaceMember',
						`async (request, _ports) => {
            const user = await _ports.auth.requireUser(request);

            const change = await parseJsonBody(request, parseWorkspaceChange);

            const changed = await changeWorkspaceMember(_ports.database, user, change);

            return changed
              ? privateJsonResponse({ ok: true })
              : privateJsonResponse({ error: "No applicable workspace membership change." }, { status: 404 });
          }`,
					)}, { auth: "verified", ability: "workspace:manage" }),
        },
        "/api/v1/auth/workspace-invitation": {
          POST: kernel.route(${renderAction(
						actions,
						'acceptWorkspaceInvitation',
						`async (request, _ports) => {
            const user = await _ports.auth.requireUser(request);

            const accepted = await authServices.workflows.acceptWorkspaceInvitation(_ports, user);

            return accepted
              ? privateJsonResponse({ ok: true })
              : privateJsonResponse({ error: "No pending workspace invitation." }, { status: 404 });
          }`,
					)}, { auth: "verified", identity: true, workspace: "account", token: "identity" }),
        },`
		: '';

	const routes = `
export function authApiRoutes(context: ModuleRouteContext): AppRouteDeclarations {
  const { kernel, dependencies } = context;

  const authServices = dependencies.container.resolve(STARTER_AUTH_SERVICES);

  const controller = new AuthController(authServices);

  return {${csrfRoute}${credentials}${changeCredentials}${samlRoutes}${githubRoutes}${oidcRoutes}${sessionLogin}${sessionAccount}${tokenLogin}${jsonRegister}${apiUser}${jsonPassword}${jsonVerify}${jsonAccountManagement}${workspaceRoutes}
  };
}`;

	// Inline handlers (characterization tests) keep the route map's original indentation.
	return actions ? routes.replace(/^ {4}/gm, '') : routes;
}
