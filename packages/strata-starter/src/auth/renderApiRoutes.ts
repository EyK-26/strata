import { type ControllerActions, renderAction } from '../controllerActions.ts';

import type { AuthRenderingContext } from './renderingContext.ts';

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
		jsonAccounts,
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
		| 'jsonAccounts'
	>,
	actions?: ControllerActions,
) {
	const tokenLogin = plan.decisions.token
		? `
        "${plan.decisions.tokenLoginPath}": {
          POST: kernel.route(${renderAction(
						actions,
						'loginWithToken',
						`async (request, _ports) => {
            const { email, password, mfa_code, tokenName, abilities } = await parseJsonBody(request, parseTokenCredentials);

            const { refused, refund } = await reserveCredential(authServices, request, email);

            if (refused) {
              recordAuthRefusal(authServices, refused, "password");

              return refused;
            }

            return runWithLoginUser(_ports, authServices, email, password, async (candidate, _ports, verification) => {
            const mfaResult = await authenticatePasswordUser(_ports, authServices, candidate, password, mfa_code, verification);

            if (!mfaResult.ok) {
              authServices.events.record("login", mfaResult.error === "mfa_required" ? "challenge" : "denied", "password");

              if (mfaResult.error === "invalid_credentials") {
                return privateJsonResponse({ error: "Invalid credentials" }, { status: 422 });
              }

              if (mfaResult.error === "mfa_required") {
                await deferAuthEffect(_ports, refund);
              }

              return privateJsonResponse({ error: mfaResult.error }, { status: mfaResult.error === "mfa_required" ? 401 : 422 });
            }

            const record = mfaResult.user;

            const user = { id: record.id, role: record.role };

${
	plan.decisions.tenantTable
		? `            const grants = await authServices.workspace.forIssuance(_ports.database, _ports.established.tenant.id, record);

            if (!grants) {
              authServices.events.record("login", "denied", "password");

              return privateJsonResponse({ error: "Active workspace membership required." }, { status: 403 });
            }

`
		: ''
}            const plain = \`strp_\${randomBytes(24).toString("hex")}\`;

            const expiryDays = authServices.config.tokenExpiryDays;

            if (expiryDays === null) {
              throw new Error("Missing API token expiry policy.");
            }

            const expiresAt = new Date(Date.now() + expiryDays * 24 * 60 * 60 * 1000);

            await runAuthWrite(_ports, user.id, async (_ports) => {
              await _ports.database.model(ApiToken).create({
                user_id: user.id,${plan.decisions.tenantTable ? '\n                tenant_id: _ports.established.tenant.id,' : ''}
                name: tokenName,
                token_hash: hashApiToken(plain, authServices.config.tokenPepper),
                abilities: JSON.stringify(grantTokenAbilities(abilities, ${plan.decisions.tenantTable ? 'grants' : 'authServices.roleAbilities(user.role)'})),
                expires_at: authTimestamp(_ports, expiresAt),
              });
            });
            const payload = privateJsonResponse({ token: plain, expires_at: expiresAt.toISOString() });

            await deferAuthEffect(_ports, refund);
            recordAuthSuccess(_ports, authServices, "login", "password");

            return payload;
            });
          }`,
					)}, { identity: true }),
        },
        "/api/v1/auth/me": {
          GET: kernel.route(${renderAction(
						actions,
						'showTokenUser',
						`async (request, _ports) => {
            const user = await _ports.auth.requireUser(request);

            const record = await authServices.directory(_ports).findByIdOrThrow(Number(user.id));

            return privateJsonResponse({
              id: record.id,
              name: record.name ?? record.email,
              email: record.email,
              role: user.role,
            });
          }`,
					)}, { auth: "required", identity: true }),
        },`
		: '';

	const jsonRegister = jsonAccounts
		? `
        "/api/v1/auth/register": {
          POST: kernel.route(${renderAction(
						actions,
						'register',
						`async (request, _ports) => {
            if (!authServices.config.registrationEnabled) {
              return privateJsonResponse({ error: "Not found" }, { status: 404 });
            }

            const { name, email, password } = await parseJsonBody(request, parseRegisterCredentials);

            const existing = await authServices.directory(_ports).findByEmail?.(email);

            const hashed = await hashPassword(password);

            if (existing) {
              return privateJsonResponse({ ok: true }, { status: 201 });
            }

            ${verify ? 'const verificationMail = ' : ''}await createRegistration(_ports, authServices, { name, email, password: hashed }${verify ? (htmlAuth ? ', "/email/verify"' : ', "/api/v1/auth/verify-email"') : ''});

            ${
							verify
								? `// SMTP follows the outermost commit, including request RLS.
            if (verificationMail) {
              await deferAuthEffect(_ports, () => authServices.mail.send(verificationMail));
            }`
								: ''
						}

            return privateJsonResponse({ ok: true }, { status: 201 });
          }`,
					)}, { throttle: "register", identity: true }),
        },`
		: '';

	const jwtLogin = plan.decisions.jwt
		? `
        "/api/auth/token": {
          POST: kernel.route(${renderAction(
						actions,
						'loginWithJwt',
						`async (request, _ports) => {
            const { email, password, mfa_code } = await parseJsonBody(request, parseLoginCredentials);

            const { refused, refund } = await reserveCredential(authServices, request, email);

            if (refused) {
              recordAuthRefusal(authServices, refused, "password");

              return refused;
            }

            return runWithLoginUser(_ports, authServices, email, password, async (candidate, _ports, verification) => {
            const mfaResult = await authenticatePasswordUser(_ports, authServices, candidate, password, mfa_code, verification);

            if (!mfaResult.ok) {
              authServices.events.record("login", mfaResult.error === "mfa_required" ? "challenge" : "denied", "password");

              if (mfaResult.error === "invalid_credentials") {
                return privateJsonResponse({ error: "Invalid credentials" }, { status: 422 });
              }

              if (mfaResult.error === "mfa_required") {
                await deferAuthEffect(_ports, refund);
              }

              return privateJsonResponse({ error: mfaResult.error }, { status: mfaResult.error === "mfa_required" ? 401 : 422 });
            }

            const record = mfaResult.user;

            const user = { id: record.id, role: record.role, emailVerifiedAt: record.email_verified_at ?? null };

            const signing = authServices.config.jwt;

            if (!signing) {
              throw new Error("JWT signing is not configured.");
            }

            const token = signJwt({
              sub: user.id,
              authVersion: record.auth_version,
              role: user.role,
              abilities: authServices.roleAbilities(user.role),${
								verify ? '\n              emailVerifiedAt: user.emailVerifiedAt ?? null,' : ''
							}
            }, signing);

            await deferAuthEffect(_ports, refund);
            recordAuthSuccess(_ports, authServices, "login", "password");

            return privateJsonResponse({
              token,
              token_type: "bearer",
              expires_in: authServices.config.jwtTtlSeconds,
            });
            });
          }`,
					)}, { identity: true }),
        },`
		: '';

	const apiUser = bearerApi
		? `
        "/api/user": {
          GET: kernel.route(${renderAction(
						actions,
						'showUser',
						`async (request, _ports) => {
            const user = await _ports.auth.requireUser(request);

            return privateJsonResponse({ id: user.id, role: user.role ?? "member" });
          }`,
					)}, { auth: "required" }),
        },
        "/api/v1/auth/logout": {
          POST: kernel.route(${renderAction(
						actions,
						'logoutBearer',
						`async (${cookie || plan.decisions.token ? 'request' : '_request'}, _ports) => {
            ${
							cookie || plan.decisions.token
								? `const { ${plan.decisions.token ? 'user, ' : ''}credentialSource } = await _ports.auth.resolveWithSource(request);\n`
								: ''
						}
            ${
							plan.decisions.token
								? `if (credentialSource === "bearer" && user?.tokenId !== undefined) {
              const tokenId = user.tokenId;

              const userId = Number(user.id);

              await runAuthWrite(_ports, userId, async (_ports) => {
                await _ports.database.model(ApiToken).repository().deleteWhere({ where: { id: tokenId, user_id: userId } });
              });
            }`
								: ''
						}

            const payload = privateJsonResponse({ ok: true });

            ${
							cookie
								? `if (credentialSource === "session") {
              const sessionAuth = authServices.session(_ports);

              const { setCookie } = await sessionAuth.signOut(request);

              payload.headers.append("set-cookie", setCookie);
            }
            `
								: ''
						}
            return payload;
          }`,
					)}, { identity: ${cookie} }),
        },`
		: '';

	const jsonPassword = jsonAccounts
		? `
        "/api/v1/auth/forgot-password": {
          POST: kernel.route(${renderAction(
						actions,
						'forgotPassword',
						`async (request, _ports) => {
            const email = await parseJsonBody(request, parseForgotPasswordEmail);

            const refused = await requestPasswordReset(_ports, authServices, request, email, "${htmlAuth ? '/reset-password' : '/api/v1/auth/reset-password'}");

            if (refused) {
              return refused;
            }

            return privateJsonResponse({ ok: true });
          }`,
					)}, { identity: true }),
        },
        "/api/v1/auth/reset-password": {
          POST: kernel.route(${renderAction(
						actions,
						'resetPassword',
						`async (request, _ports) => {
            const body = await parseJsonBody(request, (payload) => payload);

            const password = typeof body === "object" && body !== null && "password" in body ? body.password : undefined;

            const refused = await authServices.credentialAdmission(request, new URL(request.url).searchParams.get("email"), undefined, "recovery-complete");

            if (refused) {
              return refused;
            }

            if (!(await completeSignedPasswordReset(_ports, authServices, request, password))) {
              return privateJsonResponse({ error: "Invalid or expired reset link." }, { status: 403 });
            }

            return privateJsonResponse({ ok: true });
          }`,
					)}, { signed: true, identity: true }),
        },`
		: '';

	const jsonVerify = plan.decisions.jsonVerification
		? `
        "/api/v1/auth/verify-email": {
          POST: kernel.route(${renderAction(
						actions,
						'verifyEmail',
						`async (request, _ports) => {
            if (!(await completeSignedEmailVerification(_ports, authServices, request))) {
              return privateJsonResponse({ error: "Invalid or expired verification link." }, { status: 403 });
            }

            return privateJsonResponse({ ok: true });
          }`,
					)}, { signed: true, identity: true }),
        },`
		: '';

	const jsonAccountManagement =
		jsonCookieAccounts || (plan.decisions.token && (mfa || verify))
			? `
        ${
					verify
						? `"/api/v1/auth/verification-notification": {
          POST: kernel.route(${renderAction(
						actions,
						'sendVerification',
						`async (request, _ports) => {
            const refused = await issueSignedAuthMail(_ports, authServices, request, await _ports.auth.requireUser(request), "${htmlAuth ? '/email/verify' : '/api/v1/auth/verify-email'}");

            if (refused) {
              return refused;
            }

            return privateJsonResponse({ ok: true });
          }`,
					)}, { auth: "required", identity: true }),
        },`
						: ''
				}
        ${
					mfa
						? `${
								cookie
									? `"/api/v1/auth/confirm-password": {
          POST: kernel.route(${renderAction(
						actions,
						'confirmPassword',
						`async (request, _ports) => {
            const user = await _ports.auth.requireUser(request);

            const { password } = await parseJsonBody(request, (payload) => validateObject(payload, { password: [required(), stringRule()] }));

            return runWithLockedAccount(_ports, authServices, Number(user.id), async (record, _ports) => {
              if (!record?.is_active || record.auth_version !== user.authVersion) {
                throw new ConflictError("Account changed. Sign in again.");
              }

              const { refused, refund } = await reserveCredential(authServices, request, record.email);

              if (refused) {
                return refused;
              }

              if (!record.password || !(await verifyPassword(String(password), record.password))) {
                return privateJsonResponse({ error: "That password is not correct." }, { status: 422 });
              }

              await deferAuthEffect(_ports, refund);

              const response = privateJsonResponse({ ok: true });

              response.headers.append("set-cookie", createPasswordConfirmCookie(Number(user.id), record.auth_version, authServices.config.passwordConfirmation, request));

              return response;
            });
          }`,
					)}, { auth: "verified", identity: true }),
        },
`
									: ''
							}        "/api/v1/auth/mfa": {
          GET: kernel.route(${renderAction(
						actions,
						'showMfaSetup',
						`async (request, _ports) => {
            const user = await _ports.auth.requireUser(request);

            const record = await authServices.directory(_ports).findByIdOrThrow(Number(user.id));

            const secret = generateTotpSecret();

            return privateJsonResponse({ secret, otpauth: buildOtpauthUrl({ secret, account: record.email ?? "user", issuer: authServices.config.appName }) });
          }`,
					)}, { auth: "verified", identity: true }),
          POST: kernel.route(${renderAction(
						actions,
						'enrollMfa',
						`async (request, _ports) => {
            const user = await _ports.auth.requireUser(request);

            const fields = await parseJsonBody(request, (payload) => validateObject(payload, { secret: [required(), stringRule()], code: [required(), stringRule()]${cookie ? '' : ', password: [required(), stringRule()]'} }));

            const secret = String(fields.secret).trim();

            const record = await authServices.directory(_ports).findByIdOrThrow(Number(user.id));

            const { refused, refund } = await reserveCredential(authServices, request, record.email);

            if (refused) {
              return refused;
            }

${
	cookie
		? ''
		: `            if (user.tokenId === undefined || !record.password || !(await verifyPassword(fields.password, record.password))) {
              return privateJsonResponse({ error: "Confirm your password." }, { status: 403 });
            }

`
}            const step = isValidTotpEnrollmentSecret(secret) ? findTotpStep(secret, String(fields.code).trim()) : null;

            if (step === null) {
              return privateJsonResponse({ error: "Could not confirm that code." }, { status: 422 });
            }

            const recoveryCodes = await enrollMfa(_ports, authServices, user, secret, step);

            await deferAuthEffect(_ports, refund);

            return privateJsonResponse({ recoveryCodes });
          }`,
					)}, { auth: "verified", ${cookie ? 'passwordConfirm: true, ' : ''}identity: true }),
        },`
						: ''
				}`
			: '';

	const credentials =
		cookie || plan.decisions.token
			? `
        "/api/v1/auth/credentials": {
          POST: kernel.route(${renderAction(
						actions,
						'manageCredentials',
						`async (request, _ports) => {
            const { user, credentialSource } = await _ports.auth.resolveWithSource(request);

            if (!user || ${cookie ? 'credentialSource !== "session"' : 'credentialSource !== "bearer" || user.tokenId === undefined'}) {
              return privateJsonResponse({ error: "Unsupported credential." }, { status: 403 });
            }

            const command = await parseJsonBody(request, parseCredentialManagement);

            const userId = Number(user.id);

            const { email } = await authServices.directory(_ports).findByIdOrThrow(userId);

            const { refused, refund } = await reserveCredential(authServices, request, email ?? null);

            if (refused) {
              return refused;
            }

            return runWithLoginUser(_ports, authServices, email ?? "", command.password, async (account, ports, verified) => {
              if (!account?.is_active || account.id !== userId || account.auth_version !== user.authVersion || !verified(account.password)) {
                return privateJsonResponse({ error: "Confirm your password." }, { status: 403 });
              }

              await deferAuthEffect(ports, refund);
${
	cookie
		? `
              const store = authServices.session(ports).store;

              if (command.device) {
                await store.revokeDevice(userId, command.device);
              }

              const devices = await store.devices(userId, request);
`
		: ''
}
${
	plan.decisions.token
		? `
              const tokens = ports.database.model(ApiToken);

              const scope = { user_id: userId${plan.decisions.tenantTable ? ', tenant_id: ports.established.tenant.id' : ''} };

              if (command.tokenId) {
                await tokens.repository().deleteWhere({ where: { ...scope, id: command.tokenId } });
              }

              const personalTokens = await tokens.where(scope).get();
`
		: ''
}
              return privateJsonResponse({${cookie ? '\n                devices: devices.map(item => ({ ...item, device: "device:" + item.device })),' : ''}${
								plan.decisions.token
									? `
                tokens: personalTokens.map(item => ({
                  token: "token:" + item.get("id"), name: item.get("name"),
                  lastUsedAt: item.get("last_used_at"), expiresAt: item.get("expires_at"),
                })),`
									: ''
							}
              });
            });
          }`,
					)}, { auth: "required", identity: true }),
        },`
			: '';

	const csrfRoute = `
        "/api/v1/auth/csrf": {
          GET: kernel.route(${renderAction(
						actions,
						'csrf',
						`async (request, _ports) => {
            return privateJsonResponse({ token: resolveCsrfTokenForRequest(request, authServices.csrf) });
          }`,
					)}),
        },`;

	const sessionLogin = cookie
		? `
        "/api/v1/auth/login": {
          POST: kernel.route(${renderAction(
						actions,
						'loginWithCookie',
						`async (request, _ports) => {
            const { email, password, mfa_code } = await parseJsonBody(request, parseLoginCredentials);

            const { refused, refund } = await reserveCredential(authServices, request, email);

            if (refused) {
              recordAuthRefusal(authServices, refused, "password");

              return refused;
            }

            return runWithLoginUser(_ports, authServices, email, password, async (candidate, _ports, verification) => {
            const mfaResult = await authenticatePasswordUser(_ports, authServices, candidate, password, mfa_code, verification);

            if (!mfaResult.ok) {
              authServices.events.record("login", mfaResult.error === "mfa_required" ? "challenge" : "denied", "password");

              if (mfaResult.error === "invalid_credentials") {
                return privateJsonResponse({ error: "Invalid credentials" }, { status: 422 });
              }

              if (mfaResult.error === "mfa_required") {
                await deferAuthEffect(_ports, refund);
              }

              return privateJsonResponse({ error: mfaResult.error }, { status: mfaResult.error === "mfa_required" ? 401 : 422 });
            }

            const record = mfaResult.user;

            const sessionAuth = authServices.session(_ports);

            const { setCookie } = await sessionAuth.signIn(sessionUser(record), { request });

            const payload = privateJsonResponse({ ok: true });

            payload.headers.append("set-cookie", setCookie);

            await deferAuthEffect(_ports, refund);
            recordAuthSuccess(_ports, authServices, "login", "password");

            return payload;
            });
          }`,
					)}, { identity: true }),
        },`
		: '';

	const sessionOnly = cookie && !bearerApi;

	const sessionAccount = sessionOnly
		? `
        "/api/v1/auth/me": {
          GET: kernel.route(${renderAction(
						actions,
						'showCookieUser',
						`async (request, _ports) => {
            const user = await _ports.auth.requireUser(request);

            const record = await authServices.directory(_ports).findByIdOrThrow(Number(user.id));

            return privateJsonResponse({
              id: record.id,
              name: record.name ?? record.email,
              email: record.email,
              role: user.role,
            });
          }`,
					)}, { auth: "required", identity: true }),
        },
        "/api/v1/auth/logout": {
          POST: kernel.route(${renderAction(
						actions,
						'logoutCookie',
						`async (request, _ports) => {
            const sessionAuth = authServices.session(_ports);

            const { setCookie } = await sessionAuth.signOut(request);

            const payload = privateJsonResponse({ ok: true });

            payload.headers.append("set-cookie", setCookie);

            return payload;
          }`,
					)}, { identity: true }),
        },`
		: '';

	const samlRoutes = saml
		? `
        "/auth/saml": {
          GET: kernel.route(${renderAction(
						actions,
						'startSaml',
						`async (_request, _ports) => {
            if (!authServices.config.samlEnabled) {
              return new Response("Not found", { status: 404 });
            }

            const issued = createSamlStateCookie(authServices.config.oauth);

            const url = await authServices.saml(_ports).authorizationUrl(issued.state);

            return new Response(null, { status: 302, headers: { location: url, "set-cookie": issued.cookie } });
          }`,
					)}),
        },
        "/auth/saml/acs": {
          POST: kernel.route(${renderAction(
						actions,
						'completeSaml',
						`async (request, _ports) => {
            if (!authServices.config.samlEnabled) {
              return new Response("Not found", { status: 404 });
            }

            const form = await request.formData();

            const samlResponse = String(form.get("SAMLResponse") ?? "");

            const relayState = String(form.get("RelayState") ?? "");

            if (!verifySamlState(request, relayState, authServices.config.oauth)) {
              const denied = privateJsonResponse({ error: "Invalid SAML state." }, { status: 403 });

              denied.headers.append("set-cookie", clearSamlStateCookie(authServices.config.oauth));

              return denied;
            }

            const profile = await authServices.saml(_ports)
              .consumePost(samlResponse, relayState)
              .catch(() => null);

            if (!profile) {
              const failed = privateJsonResponse({ error: "Invalid SAML response." }, { status: 400 });

              failed.headers.append("set-cookie", clearSamlStateCookie(authServices.config.oauth));

              return failed;
            }

            const login = await completeBrowserSsoLogin(_ports, authServices, profile, "SAML", request);

            login.headers.append("set-cookie", clearSamlStateCookie(authServices.config.oauth));

            return login;
          }`,
					)}, { identity: true, csrf: "exempt" }),
        },`
		: '';

	const githubRoutes =
		htmlAuth && github
			? `
        "/auth/github": {
          GET: kernel.route(${renderAction(
						actions,
						'startGitHub',
						`async (_request, _ports) => {
            if (!authServices.config.oauthEnabled) {
              return new Response("Not found", { status: 404 });
            }

            const clientId = authServices.config.github.clientId;

            const clientSecret = authServices.config.github.clientSecret;

            if (!clientId || !clientSecret) {
              return new Response("Not found", { status: 404 });
            }

            const redirectUri = authServices.config.github.redirectUri;

            const issued = createOAuthStateCookie(authServices.config.oauth);

            const url = new GitHubOAuthProvider({ clientId, clientSecret, redirectUri, production: authServices.config.github.production, userAgent: authServices.config.github.userAgent }).getAuthorizationUrl(issued.state);

            return new Response(null, { status: 302, headers: { location: url, "set-cookie": issued.cookie } });
          }`,
					)}),
        },
        "/auth/github/callback": {
          GET: kernel.route(${renderAction(
						actions,
						'completeGitHub',
						`async (request, _ports) => {
            if (!authServices.config.oauthEnabled) {
              return new Response("Not found", { status: 404 });
            }

            const clientId = authServices.config.github.clientId;

            const clientSecret = authServices.config.github.clientSecret;

            if (!clientId || !clientSecret) {
              return new Response("Not found", { status: 404 });
            }

            const url = new URL(request.url);

            const code = url.searchParams.get("code");

            const state = url.searchParams.get("state");

            if (!code || !verifyOAuthState(request, state, authServices.config.oauth)) {
              const denied = privateJsonResponse({ error: "Invalid GitHub OAuth state." }, { status: 403 });

              denied.headers.append("set-cookie", clearOAuthStateCookie(authServices.config.oauth));

              return denied;
            }

            const redirectUri = authServices.config.github.redirectUri;

            const profile = await new GitHubOAuthProvider({ clientId, clientSecret, redirectUri, production: authServices.config.github.production, userAgent: authServices.config.github.userAgent })
              .exchangeCode(code)
              .catch(() => null);

            if (!profile) {
              const failed = privateJsonResponse({ error: "Invalid GitHub OAuth response." }, { status: 400 });

              failed.headers.append("set-cookie", clearOAuthStateCookie(authServices.config.oauth));

              return failed;
            }

            const login = await completeBrowserSsoLogin(_ports, authServices, profile, "GitHub", request);

            login.headers.append("set-cookie", clearOAuthStateCookie(authServices.config.oauth));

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
						`async (_request, _ports) => {
            if (!authServices.config.oauthEnabled) {
              return new Response("Not found", { status: 404 });
            }

            const issuer = authServices.config.oidc.issuer;

            const clientId = authServices.config.oidc.clientId;

            const clientSecret = authServices.config.oidc.clientSecret;

            if (!issuer || !clientId || !clientSecret) {
              return new Response("Not found", { status: 404 });
            }

            const redirectUri = authServices.config.oidc.redirectUri;

            const issued = createOAuthState(authServices.config.oauth);

            const provider = new OidcProvider({ name: "oidc", issuer, clientId, clientSecret, redirectUri, networkPolicy: authServices.config.oidc.networkPolicy });

            const { url, handshake } = await provider.createAuthorization(issued.state);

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
            if (!authServices.config.oauthEnabled) {
              return new Response("Not found", { status: 404 });
            }

            const issuer = authServices.config.oidc.issuer;

            const clientId = authServices.config.oidc.clientId;

            const clientSecret = authServices.config.oidc.clientSecret;

            if (!issuer || !clientId || !clientSecret) {
              return new Response("Not found", { status: 404 });
            }

            const url = new URL(request.url);

            const code = url.searchParams.get("code");

            const state = url.searchParams.get("state");

            const pkce = readOidcPkceCookie(request, state, authServices.config.oauth);

            if (!code || !verifySignedOAuthStateValue(state ?? "", authServices.config.oauth) || !pkce) {
              const denied = privateJsonResponse({ error: "Invalid OIDC state." }, { status: 403 });

              denied.headers.append("set-cookie", clearOidcPkceCookie(authServices.config.oauth));

              return denied;
            }

            const redirectUri = authServices.config.oidc.redirectUri;

            const profile = await new OidcProvider({ name: "oidc", issuer, clientId, clientSecret, redirectUri, networkPolicy: authServices.config.oidc.networkPolicy })
              .exchangeCode(code, redirectUri, pkce)
              .catch(() => null);

            if (!profile) {
              const failed = privateJsonResponse({ error: "Invalid OIDC response." }, { status: 400 });

              failed.headers.append("set-cookie", clearOidcPkceCookie(authServices.config.oauth));

              return failed;
            }

            const login = await completeBrowserSsoLogin(_ports, authServices, profile, "OIDC", request);

            login.headers.append("set-cookie", clearOidcPkceCookie(authServices.config.oauth));

            return login;
          }`,
					)}, { identity: true }),
        },`
			: '';

	const apiRoutes = plan.decisions.users
		? `
${
	actions
		? `export function authApiRoutes(context: ModuleRouteContext): AppRouteMap {
      const { kernel, dependencies } = context;

      const authServices = dependencies.container.resolve(STARTER_AUTH_SERVICES);

      const controller = new AuthController(authServices);`
		: `    routes({ kernel, dependencies }) {
      const authServices = dependencies.container.resolve(STARTER_AUTH_SERVICES);`
}

      return {${csrfRoute}${credentials}${samlRoutes}${githubRoutes}${oidcRoutes}${sessionLogin}${sessionAccount}${tokenLogin}${jsonRegister}${jwtLogin}${apiUser}${jsonPassword}${jsonVerify}${jsonAccountManagement}
      };
    }${actions ? '' : ','}`
		: '';

	return actions ? apiRoutes.replace(/^ {4}/gm, '') : apiRoutes;
}
