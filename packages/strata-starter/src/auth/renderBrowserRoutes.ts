import type { AuthRenderingContext } from './renderingContext.ts';

function renderMfaRoutes(): string {
	return `
        "/login/mfa": {
          GET: kernel.route(controller.showMfaChallenge, { surface: "web", auth: "guest", identity: true, workspace: "account" }),
          POST: kernel.route(controller.completeMfaChallenge, { surface: "web", identity: true, workspace: "account" }),
        },
        "/confirm-password": {
          GET: kernel.route(controller.showPasswordConfirmation, { surface: "web", auth: "verified" }),
          POST: kernel.route(controller.confirmPassword, { surface: "web", auth: "verified", identity: true, workspace: "account" }),
        },
        "/account/mfa": {
          GET: kernel.route(controller.showMfaSetup, { surface: "web", auth: "verified", identity: true, workspace: "account" }),
          POST: kernel.route(controller.enrollMfa, { surface: "web", auth: "verified", passwordConfirm: true, identity: true, workspace: "account" }),
        },`;
}

export function renderBrowserAuthRoutes({
	htmlAuth,
	mfa,
	verify,
}: Pick<AuthRenderingContext, 'htmlAuth' | 'mfa' | 'verify'>): string {
	if (!htmlAuth) {
		return '';
	}

	const verifyRoutes = verify
		? `
        "/email/verify": {
          GET: kernel.route(controller.verifyEmail, { surface: "web", identity: true, workspace: "account" }),
        },
        "/email/verification-notification": {
          POST: kernel.route(controller.sendVerification, { surface: "web", auth: "required", identity: true, workspace: "account" }),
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
          GET: kernel.route(controller.showLogin, { surface: "web", auth: "guest" }),
          POST: kernel.route(controller.login, { surface: "web", identity: true, workspace: "account" }),
        },
        "/register": {
          GET: kernel.route(controller.showRegistration, { surface: "web", auth: "guest" }),
          POST: kernel.route(controller.register, { surface: "web", throttle: "register", onThrottled: controller.registrationThrottled, identity: true, workspace: "account" }),
        },
        "/forgot-password": {
          GET: kernel.route(controller.showForgotPassword, { surface: "web", auth: "guest" }),
          POST: kernel.route(controller.forgotPassword, { surface: "web", identity: true, workspace: "account" }),
        },
        "/reset-password": {
          GET: kernel.route(controller.showResetPassword, { surface: "web", signed: true }),
          POST: kernel.route(controller.resetPassword, { surface: "web", signed: true, identity: true, workspace: "account" }),
        },
        "/logout": {
          POST: kernel.route(controller.logout, { surface: "web", auth: "required", identity: true, workspace: "account" }),
        },${verifyRoutes}${mfa ? renderMfaRoutes() : ''}
  };
}`;

	return routes.replace(/^ {4}/gm, '');
}
