import { type ControllerActions, renderAction } from '../controllerActions.ts';

import type { AuthRenderingContext } from './renderingContext.ts';

/** Module-level helpers of the browser controller. */
export function renderBrowserHelpers(): string {
	return `
function redirectTo(path: string, status = 302): Response {
  return new Response(null, { status, headers: { location: path } });
}

function validateFields<T>(fields: Record<string, string>, parse: (fields: Record<string, string>) => T) {
  try {
    return { valid: true as const, data: parse(fields) };
  } catch (error) {
    if (!(error instanceof ValidationError)) {
      throw error;
    }

    return { valid: false as const, errors: normalizeFieldErrors(error.details) };
  }
}
`;
}

function renderMfaRoutes(actions?: ControllerActions): string {
	return `
        "/login/mfa": {
          GET: kernel.route(${renderAction(
						actions,
						'showMfaChallenge',
						`async (request, _ports) => {
            if (!(await authServices.workflows.hasPendingMfa(_ports, request))) {
              return redirectTo("/login");
            }

            return views.render("mfa-challenge", { layout: { title: "MFA" }, errors: {}, code: "" }, { request });
          }`,
					)}, { surface: "web", auth: "guest", identity: true, workspace: "account" }),
          POST: kernel.route(${renderAction(
						actions,
						'completeMfaChallenge',
						`async (request, _ports) => {
            const { fields } = await parseFormBody(request);

            const outcome = await authServices.workflows.completeMfaChallenge(_ports, request, fields.code ?? "");

            if (outcome.status === "invalid-code") {
              return views.render("mfa-challenge", { layout: { title: "MFA" }, errors: { code: "That code is not valid." }, code: "" }, { request });
            }

            return outcome.response;
          }`,
					)}, { surface: "web", identity: true, workspace: "account" }),
        },
        "/confirm-password": {
          GET: kernel.route(${renderAction(
						actions,
						'showPasswordConfirmation',
						`async (request) =>
            views.render("confirm-password", { layout: { title: "Confirm password" }, errors: {}, password: "" }, { request })`,
					)}, { surface: "web", auth: "verified" }),
          POST: kernel.route(${renderAction(
						actions,
						'confirmPassword',
						`async (request, _ports) => {
            const user = await _ports.auth.user(request);

            if (!user) {
              return redirectTo("/login");
            }

            const { fields } = await parseFormBody(request);

            const outcome = await authServices.workflows.confirmPassword(_ports, request, user, fields.password ?? "");

            switch (outcome.status) {
              case "refused":
                return outcome.response;
              case "changed":
                return redirectTo("/login");
              case "incorrect":
                return views.render("confirm-password", { layout: { title: "Confirm password" }, errors: { password: "That password is not correct." }, password: "" }, { request });
            }

            const confirmed = redirectTo(sanitizeInternalPath(new URL(request.url).searchParams.get("redirect") ?? "/account/mfa", "/account/mfa"));

            confirmed.headers.append("set-cookie", outcome.setCookie);

            return confirmed;
          }`,
					)}, { surface: "web", auth: "verified", identity: true, workspace: "account" }),
        },
        "/account/mfa": {
          GET: kernel.route(${renderAction(
						actions,
						'showMfaSetup',
						`async (request, _ports) => {
            const proposal = await authServices.workflows.beginMfaEnrollment(_ports, await _ports.auth.user(request));

            return views.render("mfa-setup", { layout: { title: "MFA" }, errors: {}, ...proposal }, { request });
          }`,
					)}, { surface: "web", auth: "verified", identity: true, workspace: "account" }),
          POST: kernel.route(${renderAction(
						actions,
						'enrollMfa',
						`async (request, _ports) => {
            const user = await _ports.auth.user(request);

            if (!user) {
              return redirectTo("/login");
            }

            const { fields } = await parseFormBody(request);

            const secret = (fields.secret ?? "").trim();

            const outcome = await authServices.workflows.enrollMfa(_ports, request, user, { secret, code: fields.code ?? "", proof: fields.proof ?? "" });

            switch (outcome.status) {
              case "refused":
                return outcome.response;
              case "unconfirmed":
                return redirectTo("/confirm-password");
              case "already-enrolled":
                return redirectTo("/account/mfa");
              case "invalid-code": {
                const proposal = await authServices.workflows.beginMfaEnrollment(_ports, user);

                return views.render("mfa-setup", { layout: { title: "MFA" }, errors: { code: "Could not confirm that code or setup proposal." }, ...proposal }, { request });
              }
              case "enrolled": {
                const render = async () => {
                  const response = await views.render("mfa-setup", {
                    layout: { title: "MFA" }, errors: {}, mfaEnabled: true,
                    recoveryCodes: outcome.recoveryCodes, recoveryCodesRemaining: outcome.recoveryCodes.length,
                  }, { request });

                  if (outcome.setCookie) {
                    response.headers.append("set-cookie", outcome.setCookie);
                  }

                  return response;
                };

                return outcome.setCookie ? authServices.workflows.rotateBrowserCsrf(render) : render();
              }
            }
          }`,
					)}, { surface: "web", auth: "verified", passwordConfirm: true, identity: true, workspace: "account" }),
        },`;
}

export function renderBrowserAuthRoutes(
	{
		htmlAuth,
		mfa,
		verify,
		github,
		oidc,
		saml,
	}: Pick<AuthRenderingContext, 'htmlAuth' | 'mfa' | 'verify' | 'github' | 'oidc' | 'saml'>,
	actions?: ControllerActions,
): string {
	if (!htmlAuth) {
		return '';
	}

	const registered = `return flashResponse(
              redirectTo("/login"),
              { level: "success", message: "If that email is available, continue from the sign-in page." }, authServices.flash,
            );`;

	const resetForm = (errors: string, status = 200) =>
		`views.render("reset-password", { layout: { title: "Reset password" }, errors: ${errors}, password: "", email, action: \`\${new URL(request.url).pathname}\${new URL(request.url).search}\` }, { request, status: ${status} })`;

	const enterpriseLoginProps = `${github ? ', githubLogin: Boolean(authServices.config.oauthEnabled && authServices.config.github.clientId && authServices.config.github.clientSecret)' : ''}${oidc ? ', oidcLogin: authServices.config.enterpriseLoginAllowed(request, _ports.established.tenant.id, "oidc")' : ''}${saml ? ', samlLogin: authServices.config.enterpriseLoginAllowed(request, _ports.established.tenant.id, "saml")' : ''}`;

	const loginErrors =
		saml || oidc
			? 'new URL(request.url).searchParams.get("sso_error") === "1" ? { form: "Enterprise sign-in did not complete. Try again or contact your administrator." } : {}'
			: '{}';

	const verifyRoutes = verify
		? `
        "/email/verify": {
          GET: kernel.route(${renderAction(
						actions,
						'verifyEmail',
						`async (request, _ports) => {
            const url = new URL(request.url);

            if (url.searchParams.get("signature")) {
              assertValidSignature(request, authServices.config.signatureSecret);

              const outcome = await authServices.workflows.verifyEmail(_ports, request);

              if (outcome.status === "verified" && outcome.matchesBrowserSession) {
                return flashResponse(redirectTo("/"), { level: "success", message: "Email verified." }, authServices.flash);
              }

              return flashResponse(
                redirectTo("/login"),
                outcome.status === "verified"
                  ? { level: "success", message: "Email verified. Sign in." }
                  : { level: "error", message: "Invalid or expired verification link." },
                authServices.flash,
              );
            }

            return views.render("verify-email", { layout: { title: "Verify email" } }, { request });
          }`,
					)}, { surface: "web", identity: true, workspace: "account" }),
        },
        "/email/verification-notification": {
          POST: kernel.route(${renderAction(
						actions,
						'sendVerification',
						`async (request, _ports) => {
            const user = await _ports.auth.requireUser(request);

            const outcome = await authServices.workflows.sendVerification(_ports, request, user, { link: "/email/verify" });

            if (outcome.status === "refused") {
              return outcome.response;
            }

            return flashResponse(redirectTo("/email/verify"), { level: "info", message: "If verification is needed, a link is on its way." }, authServices.flash);
          }`,
					)}, { surface: "web", auth: "required", identity: true, workspace: "account" }),
        },`
		: '';

	const routes = `
export function authWebRoutes(context: ModuleRouteContext): AppRouteDeclarations {
  const { kernel, dependencies } = context;

  const authServices = dependencies.container.resolve(STARTER_AUTH_SERVICES);

  const views = dependencies.container.resolve(CORE_VIEW_RENDERER_TOKEN).namespace("auth", { headers: { "Cache-Control": "private, no-store" } });

  const controller = new AuthWebController(authServices, views);

  return {
        "/login": {
          GET: kernel.route(${renderAction(
						actions,
						'showLogin',
						`async (request${oidc || saml ? ', _ports' : ''}) =>
            views.render("login", { layout: { title: "Sign in" }, errors: ${loginErrors}, email: "", password: ""${enterpriseLoginProps} }, { request })`,
					)}, { surface: "web", auth: "guest" }),
          POST: kernel.route(${renderAction(
						actions,
						'login',
						`async (request, _ports) => {
            const { fields } = await parseFormBody(request);

            const input = validateFields(fields, parseLoginCredentials);

            if (!input.valid) {
              return views.render("login", { layout: { title: "Sign in" }, errors: input.errors, email: fields.email?.slice(0, 254) ?? ""${enterpriseLoginProps} }, { request, status: 422 });
            }

            const outcome = await authServices.workflows.signInBrowser(_ports, request, input.data);

            if (outcome.status === "denied") {
              return views.render("login", { layout: { title: "Sign in" }, errors: { email: "These credentials do not match our records." }, email: fields.email?.slice(0,254) ?? ""${enterpriseLoginProps} }, { request });
            }

            return outcome.response;
          }`,
					)}, { surface: "web", identity: true, workspace: "account" }),
        },
        "/register": {
          GET: kernel.route(${renderAction(
						actions,
						'showRegistration',
						`async (request, _ports) => {
            if (!authServices.config.registrationEnabled) {
              return new Response("Not found", { status: 404 });
            }

            return views.render("register", { layout: { title: "Create account" }, errors: {}, name: "", email: "", password: "" }, { request });
          }`,
					)}, { surface: "web", auth: "guest" }),
          POST: kernel.route(${renderAction(
						actions,
						'register',
						`async (request, _ports) => {
            if (!authServices.config.registrationEnabled) {
              return new Response("Not found", { status: 404 });
            }

            const { fields } = await parseFormBody(request);

            const input = validateFields(fields, parseRegisterCredentials);

            if (!input.valid) {
              return views.render("register", { layout: { title: "Create account" }, errors: input.errors, name: fields.name?.slice(0, 200) ?? "", email: fields.email?.slice(0, 254) ?? "" }, { request, status: 422 });
            }

            // The response is the same whether or not the email was taken.
            await authServices.workflows.register(_ports, input.data${verify ? ', { verificationLink: "/email/verify" }' : ''});

            ${registered}
          }`,
					)}, { surface: "web", throttle: "register", onThrottled: ${renderAction(
						actions,
						'registrationThrottled',
						`async (request) =>
              views.render("register", { layout: { title: "Create account" }, errors: { form: "Too many registration attempts. Try again shortly." }, name: "", email: "", password: "" }, { request, status: 429 })`,
					)}, identity: true, workspace: "account" }),
        },
        "/forgot-password": {
          GET: kernel.route(${renderAction(
						actions,
						'showForgotPassword',
						`async (request) =>
            views.render("forgot-password", { layout: { title: "Forgot password" }, errors: {}, email: "" }, { request })`,
					)}, { surface: "web", auth: "guest" }),
          POST: kernel.route(${renderAction(
						actions,
						'forgotPassword',
						`async (request, _ports) => {
            const { fields } = await parseFormBody(request);

            const input = validateFields(fields, parseForgotPasswordEmail);

            if (!input.valid) {
              return views.render("forgot-password", { layout: { title: "Forgot password" }, errors: input.errors, email: fields.email?.slice(0, 254) ?? "" }, { request, status: 422 });
            }

            const outcome = await authServices.workflows.requestPasswordReset(_ports, request, input.data, { link: "/reset-password" });

            if (outcome.status === "refused") {
              return outcome.response;
            }

            return flashResponse(redirectTo("/forgot-password"), {
              level: "success",
              message: "If that account exists, a reset link is on its way.",
            }, authServices.flash);
          }`,
					)}, { surface: "web", identity: true, workspace: "account" }),
        },
        "/reset-password": {
          GET: kernel.route(${renderAction(
						actions,
						'showResetPassword',
						`async (request, _ports) => {
            const email = new URL(request.url).searchParams.get("email") ?? "";

            return ${resetForm('{}')};
          }`,
					)}, { surface: "web", signed: true }),
          POST: kernel.route(${renderAction(
						actions,
						'resetPassword',
						`async (request, _ports) => {
            const { fields } = await parseFormBody(request);

            const email = new URL(request.url).searchParams.get("email") ?? fields.email ?? "";

            const outcome = await authServices.workflows.resetPassword(_ports, request, { email, password: fields.password ?? "" });

            if (outcome.status === "refused") {
              return outcome.response;
            }

            if (outcome.status === "invalid") {
              return ${resetForm('{ form: "Invalid or expired reset link." }', 403)};
            }

            if (outcome.status === "invalid-password") {
              return ${resetForm('{ password: "Use a password between 8 and 1024 characters." }', 422)};
            }

            return flashResponse(redirectTo("/login"), { level: "success", message: "Password updated. Sign in." }, authServices.flash);
          }`,
					)}, { surface: "web", signed: true, identity: true, workspace: "account" }),
        },
        "/logout": {
          POST: kernel.route(${renderAction(
						actions,
						'logout',
						`async (request, _ports) => {
            const { credentialSource } = await _ports.auth.resolveWithSource(request);

            if (credentialSource !== "session") {
              throw new UnauthorizedError("Browser session authentication is required.");
            }

            return authServices.workflows.signOutBrowser(_ports, request, "/");
          }`,
					)}, { surface: "web", auth: "required", identity: true, workspace: "account" }),
        },${verifyRoutes}${mfa ? renderMfaRoutes(actions) : ''}
  };
}`;

	// Inline handlers (characterization tests) keep the route map's original indentation.
	return actions ? routes.replace(/^ {4}/gm, '') : routes;
}
