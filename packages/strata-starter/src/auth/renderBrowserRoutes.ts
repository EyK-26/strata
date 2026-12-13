import { type ControllerActions, renderAction } from '../controllerActions.ts';

import type { AuthRenderingContext } from './renderingContext.ts';

export function renderMfaChallengeRoutes(actions?: ControllerActions): string {
	return `        "/login/mfa": {
          GET: kernel.route(${renderAction(
						actions,
						'showMfaChallenge',
						`async (request, _ports) => {
            const pending = authServices.pendingMfa.read(request);

            const record = pending ? await authServices.directory(_ports).findByIdOrThrow(pending.userId).catch(() => null) : null;

            if (!record?.is_active || record.auth_version !== pending?.authVersion) {
              return redirectTo("/login");
            }

            return views.render("mfa-challenge", { layout: { title: "MFA" }, errors: {}, code: "" }, { request });
          }`,
					)}, { surface: "web", auth: "guest", identity: true }),
          POST: kernel.route(${renderAction(
						actions,
						'completeMfaChallenge',
						`async (request, _ports) => {
            const pending = authServices.pendingMfa.read(request);

            if (!pending) {
              authServices.events.record("login", "denied", "mfa");

              return redirectTo("/login");
            }

            const { fields } = await parseFormBody(request);

            const submitted = (fields.code ?? "").trim();

            return runWithLockedAccount(_ports, pending.userId, async (record, _ports) => {
            if (!record?.is_active || record.auth_version !== pending.authVersion) {
              authServices.events.record("login", "denied", "mfa");

              const failed = redirectTo("/login");

              failed.headers.append("set-cookie", authServices.pendingMfa.clearCookie());

              return failed;
            }

            const refused = await authServices.credentialAdmission(request, record.email);

            if (refused) {
              recordAuthRefusal(authServices, refused, "mfa");

              return refused;
            }

            const mfaResult = completePasswordLogin(record, { mfaCode: submitted }, authServices.mfaSecrets, authServices.config.tokenPepper);

            if (!mfaResult.ok) {
              authServices.events.record("login", "denied", "mfa");

              return views.render("mfa-challenge", { layout: { title: "MFA" }, errors: { code: "That code is not valid." }, code: "" }, { request });
            }

            await persistAuthTotp(_ports, pending.userId, record.mfa_secret, mfaResult.consumedTotpStep);
            await persistAuthRecovery(_ports, pending.userId, record.mfa_recovery_codes, mfaResult.consumedRecoveryHash);
            const signed = await authServices.session(_ports).signInRedirect(sessionUser(record), "/");

            signed.headers.append("set-cookie", authServices.pendingMfa.clearCookie());
            recordAuthSuccess(_ports, authServices, "login", "mfa");

            return signed;
            });
          }`,
					)}, { surface: "web", identity: true }),
        },
`;
}

export function renderBrowserAuthRoutes(
	{ htmlAuth, mfa, verify }: Pick<AuthRenderingContext, 'htmlAuth' | 'mfa' | 'verify'>,
	actions?: ControllerActions,
) {
	const mfaLoginBranch = `if (!mfaResult.ok) {
                ${
									mfa
										? `if (mfaResult.error === "mfa_required") {
                  const pending = redirectTo("/login/mfa");

                  pending.headers.append("set-cookie", authServices.pendingMfa.setCookie(mfaResult.user.id, mfaResult.user.auth_version));
                  authServices.events.record("login", "challenge", "password");

                  return pending;
                }`
										: ''
								}

                authServices.events.record("login", "denied", "password");

                return views.render("login", { layout: { title: "Sign in" }, errors: { email: "These credentials do not match our records." }, email, password: "" }, { request });
              }`;

	const registerSuccessExisting = `return flashResponse(
                redirectTo("/login"),
                { level: "success", message: "If that email is available, continue from the sign-in page." }, authServices.flash,
              );`;

	const verifyRegisterBranch = `return flashResponse(
                redirectTo("/login"),
                { level: "success", message: "If that email is available, continue from the sign-in page." }, authServices.flash,
              );`;

	const cookieRoutes = htmlAuth
		? `
${
	actions
		? `export function authWebRoutes(context: ModuleRouteContext): AppRouteMap {
      const { kernel, dependencies } = context;

      const authServices = dependencies.container.resolve(STARTER_AUTH_SERVICES);

      const views = dependencies.container.resolve(CORE_VIEW_RENDERER_TOKEN).namespace("auth", { headers: { "Cache-Control": "private, no-store" } });

      const controller = new AuthWebController(authServices, views);`
		: `    webRoutes({ kernel, dependencies }) {
      const authServices = dependencies.container.resolve(STARTER_AUTH_SERVICES);

      const views = dependencies.container.resolve(CORE_VIEW_RENDERER_TOKEN).namespace("auth", { headers: { "Cache-Control": "private, no-store" } });`
}

      return {
        "/login": {
          GET: kernel.route(${renderAction(
						actions,
						'showLogin',
						`async (request) =>
            views.render("login", { layout: { title: "Sign in" }, errors: {}, email: "", password: "" }, { request })`,
					)}, { surface: "web", auth: "guest" }),
          POST: kernel.route(${renderAction(
						actions,
						'login',
						`async (request, _ports) => {
              const { fields } = await parseFormBody(request);

              const { email, password, mfa_code } = parseLoginCredentials(fields);

              const refused = await authServices.credentialAdmission(request, email);

              if (refused) {
                recordAuthRefusal(authServices, refused, "password");

                return refused;
              }

              return runWithLoginUser(_ports, email, password, async (candidate, _ports, verification) => {
              const mfaResult = await authenticatePasswordUser(_ports, authServices, candidate, password, mfa_code, verification);

              ${mfaLoginBranch}

              const user = mfaResult.user;

              const signed = await authServices.session(_ports).signInRedirect(sessionUser(user), "/");

              recordAuthSuccess(_ports, authServices, "login", "password");

              return signed;
              });
            }`,
					)}, { surface: "web", identity: true }),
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

              const { name, email, password } = parseRegisterCredentials(fields);

              const existing = await authServices.directory(_ports).findByEmail?.(email);

              await hashPassword(password);

              if (existing) {
                ${registerSuccessExisting}
              }

              const hashed = await hashPassword(password);

              ${verify ? 'const verificationMail = ' : ''}await createRegistration(_ports, authServices, { name, email, password: hashed }${verify ? ', "/email/verify"' : ''});

              ${
								verify
									? `// SMTP follows the outermost commit, including request RLS.
              if (verificationMail) {
                await deferAuthEffect(_ports, () => authServices.mail.send(verificationMail));
              }`
									: ''
							}

              ${verifyRegisterBranch}
            }`,
					)}, { surface: "web", throttle: "register", onThrottled: ${renderAction(
						actions,
						'registrationThrottled',
						`async (request) =>
              views.render("register", { layout: { title: "Create account" }, errors: { form: "Too many registration attempts. Try again shortly." }, name: "", email: "", password: "" }, { request, status: 429 })`,
					)}, identity: true }),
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

            const email = parseForgotPasswordEmail(fields);

            const refused = await authServices.credentialAdmission(request, email);

            if (refused) {
              return refused;
            }

            const user = await authServices.directory(_ports).findByEmail?.(email);

            if (user) {
              await issueSignedAuthMail(_ports, authServices, email, "Reset your password", "/reset-password", AUTH_ONE_TIME_PURPOSES.passwordReset, user.id, { email });
            }

            return flashResponse(redirectTo("/forgot-password"), {
              level: "success",
              message: "If that account exists, a reset link is on its way.",
            }, authServices.flash);
          }`,
					)}, { surface: "web", identity: true }),
        },
        "/reset-password": {
          GET: kernel.route(${renderAction(
						actions,
						'showResetPassword',
						`async (request, _ports) => {
            const email = new URL(request.url).searchParams.get("email") ?? "";

            return views.render("reset-password", { layout: { title: "Reset password" }, errors: {}, password: "", email, action: \`\${new URL(request.url).pathname}\${new URL(request.url).search}\` }, { request });
          }`,
					)}, { surface: "web", signed: true }),
          POST: kernel.route(${renderAction(
						actions,
						'resetPassword',
						`async (request, _ports) => {
            const { fields } = await parseFormBody(request);

            const email = new URL(request.url).searchParams.get("email") ?? fields.email ?? "";

            const password = fields.password ?? "";

            const refused = await authServices.credentialAdmission(request, email);

            if (refused) {
              return refused;
            }

            if (!email || !(await completeSignedPasswordReset(_ports, authServices, request, password))) {
              return views.render("reset-password", { layout: { title: "Reset password" }, errors: { password: "Invalid or expired reset link." }, password: "", email, action: \`\${new URL(request.url).pathname}\${new URL(request.url).search}\` }, { request });
            }

            return flashResponse(redirectTo("/login"), { level: "success", message: "Password updated. Sign in." }, authServices.flash);
          }`,
					)}, { surface: "web", signed: true, identity: true }),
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

            return authServices.session(_ports).signOutRedirect(request, "/");
          }`,
					)}, { surface: "web", auth: "required", identity: true }),
        },${
					verify
						? `
        "/email/verify": {
          GET: kernel.route(${renderAction(
						actions,
						'verifyEmail',
						`async (request, _ports) => {
            const url = new URL(request.url);

            if (url.searchParams.get("signature")) {
              assertValidSignature(request, authServices.config.signatureSecret);

              if (await completeSignedEmailVerification(_ports, authServices, request)) {
                return flashResponse(
                  redirectTo("/login"),
                  { level: "success", message: "Email verified. Sign in." }, authServices.flash,
                );
              }

              return flashResponse(
                redirectTo("/login"),
                { level: "error", message: "Invalid or expired verification link." }, authServices.flash,
              );
            }

            return views.render("verify-email", { layout: { title: "Verify email" } }, { request });
          }`,
					)}, { surface: "web", identity: true }),
        },
        "/email/verification-notification": {
          POST: kernel.route(${renderAction(
						actions,
						'sendVerification',
						`async (request, _ports) => {
            const user = await _ports.auth.user(request);

            if (user) {
              const record = await authServices.directory(_ports).findByIdOrThrow(Number(user.id));

              await issueSignedAuthMail(_ports, authServices, record.email ?? "", "Verify your email", "/email/verify", AUTH_ONE_TIME_PURPOSES.emailVerify, Number(record.id), { id: String(record.id) });
            }

            return flashResponse(redirectTo("/email/verify"), { level: "info", message: "Verification link sent." }, authServices.flash);
          }`,
					)}, { surface: "web", auth: "required", identity: true }),
        },`
						: ''
				}${
					mfa
						? `
${renderMfaChallengeRoutes(actions)}        "/confirm-password": {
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

            const password = fields.password ?? "";

            return runWithLockedAccount(_ports, Number(user.id), async (record, _ports) => {
            if (!record?.is_active || record.auth_version !== user.authVersion) {
              return redirectTo("/login");
            }

            const refused = await authServices.credentialAdmission(request, record.email);

            if (refused) {
              return refused;
            }

            if (!record.password || !(await verifyPassword(password, record.password))) {
              return views.render("confirm-password", { layout: { title: "Confirm password" }, errors: { password: "That password is not correct." }, password: "" }, { request });
            }

            const next = sanitizeInternalPath(new URL(request.url).searchParams.get("redirect") ?? "/account/mfa");

            const confirmed = redirectTo(next);

            confirmed.headers.append("set-cookie", createPasswordConfirmCookie(Number(user.id), record.auth_version, authServices.config.passwordConfirmation));

            return confirmed;
            });
          }`,
					)}, { surface: "web", auth: "verified", identity: true }),
        },
        "/account/mfa": {
          GET: kernel.route(${renderAction(
						actions,
						'showMfaSetup',
						`async (request, _ports) => {
            const secret = generateTotpSecret();

            const user = await _ports.auth.user(request);

            const record = user ? await authServices.directory(_ports).findByIdOrThrow(Number(user.id)) : null;

            const otpauth = buildOtpauthUrl({
              secret,
              account: record?.email ?? "user",
              issuer: authServices.config.appName,
            });

            return views.render("mfa-setup", { layout: { title: "MFA" }, errors: {}, code: "", secret, otpauth }, { request });
          }`,
					)}, { surface: "web", auth: "verified", identity: true }),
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

            const submitted = (fields.code ?? "").trim();

            const record = await authServices.directory(_ports).findByIdOrThrow(Number(user.id));

            const refused = await authServices.credentialAdmission(request, record.email);

            if (refused) {
              return refused;
            }

            const step = secret ? findTotpStep(secret, submitted) : null;

            if (step === null) {
              return views.render("mfa-setup", {
                  layout: { title: "MFA" },
                  errors: { code: "Could not confirm that code." },
                  code: "",
                  secret,
                  otpauth: buildOtpauthUrl({ secret, account: "user", issuer: authServices.config.appName }),
                }, { request });
            }

            const recoveryCodes = await enrollMfa(_ports, authServices, user, secret, step);

            return views.render("mfa-setup", {
                layout: { title: "MFA" },
                errors: {},
                code: "",
                secret,
                otpauth: buildOtpauthUrl({ secret, account: "user", issuer: authServices.config.appName }),
                recoveryCodes,
              }, { request });
          }`,
					)}, { surface: "web", auth: "verified", passwordConfirm: true, identity: true }),
        },`
						: ''
				}
      };
    }${actions ? '' : ','}`
		: '';

	return actions ? cookieRoutes.replace(/^ {4}/gm, '') : cookieRoutes;
}
