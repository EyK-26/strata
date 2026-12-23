import { UnauthorizedError, ValidationError } from '@getstrata/core/errors/http';
import { flashResponse } from '@getstrata/core/http/flashSession';
import { sanitizeInternalPath } from '@getstrata/core/http/safeInternalPath';
import { assertValidSignature } from '@getstrata/core/http/signedUrl';
import { normalizeFieldErrors } from '@getstrata/core/http/webErrorResponse';
import type { NamespacedViewRenderer } from '@getstrata/core/view';

import type { BusinessRouteHandler } from '../persistenceContracts';
import { parseFormBody } from '../web/forms';

import type { AccountPersistence } from './accountDirectory';
import { newPasswordHelp } from './accountPassword';
import {
	parseForgotPasswordEmail,
	parseLoginCredentials,
	parseRegisterCredentials,
} from './accountWorkflows';
import type { AccountConfig, AccountServices } from './accounts';

function redirectTo(path: string, status = 302): Response {
	return new Response(null, { status, headers: { location: path } });
}

function validateFields<T>(
	fields: Record<string, string>,
	parse: (fields: Record<string, string>) => T,
) {
	try {
		return { valid: true as const, data: parse(fields) };
	} catch (error) {
		if (!(error instanceof ValidationError)) {
			throw error;
		}

		return { valid: false as const, errors: normalizeFieldErrors(error.details) };
	}
}

export interface AccountWebControllerOptions {
	/** Send verification links when registering an account. */
	readonly emailVerification?: boolean;
	/** Display configured, enabled login providers. */
	readonly github?: boolean;
	readonly oidc?: boolean;
	readonly saml?: boolean;
}

type AccountWebServices = Required<
	Pick<AccountServices<AccountConfig>, 'config' | 'workflows' | 'flash'>
> & {
	readonly accounts: {
		directory(ports: AccountPersistence): {
			findByIdOrThrow(id: number): Promise<{ readonly password?: string | null }>;
		};
	};
};

/** Browser account actions rendered by the application's auth views. */
export class AccountWebController {
	constructor(
		protected readonly authServices: AccountWebServices,
		protected readonly views: NamespacedViewRenderer,
		private readonly options: AccountWebControllerOptions = {},
	) {}

	private loginErrors(request: Request) {
		return (this.options.oidc || this.options.saml) &&
			new URL(request.url).searchParams.get('sso_error') === '1'
			? { form: 'Enterprise sign-in did not complete. Try again or contact your administrator.' }
			: {};
	}

	private loginProviders(request: Request, tenantId: number) {
		const { config } = this.authServices;

		const enterpriseSsoRequired = config.enterpriseSsoRequired(tenantId);

		return {
			enterpriseSsoRequired,
			...(this.options.github
				? {
						githubLogin: Boolean(
							!enterpriseSsoRequired &&
							config.oauthEnabled &&
							config.github.clientId &&
							config.github.clientSecret,
						),
					}
				: {}),
			...(this.options.oidc
				? { oidcLogin: config.enterpriseLoginAllowed(request, tenantId, 'oidc') }
				: {}),
			...(this.options.saml
				? { samlLogin: config.enterpriseLoginAllowed(request, tenantId, 'saml') }
				: {}),
		};
	}

	readonly verifyEmail: BusinessRouteHandler = async (request, ports) => {
		const { authServices, views } = this;

		const url = new URL(request.url);

		if (url.searchParams.get('signature')) {
			assertValidSignature(request, authServices.config.signatureSecret);

			const outcome = await authServices.workflows.verifyEmail(ports, request);

			if (outcome.status === 'verified' && outcome.matchesBrowserSession) {
				return flashResponse(
					redirectTo('/'),
					{ level: 'success', message: 'Email verified.' },
					authServices.flash,
				);
			}

			return flashResponse(
				redirectTo('/login'),
				outcome.status === 'verified'
					? { level: 'success', message: 'Email verified. Sign in.' }
					: { level: 'error', message: 'Invalid or expired verification link.' },
				authServices.flash,
			);
		}

		return views.render('verify-email', { layout: { title: 'Verify email' } }, { request });
	};

	readonly sendVerification: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const outcome = await authServices.workflows.sendVerification(ports, request, user, {
			link: '/email/verify',
		});

		if (outcome.status === 'refused') {
			return outcome.response;
		}

		return flashResponse(
			redirectTo('/email/verify'),
			{ level: 'info', message: 'If verification is needed, a link is on its way.' },
			authServices.flash,
		);
	};

	private renderLogin(
		request: Request,
		tenantId: number,
		fields: Record<string, unknown>,
		status?: number,
	) {
		const providers = this.loginProviders(request, tenantId);

		const missingProvider =
			providers.enterpriseSsoRequired && !providers.oidcLogin && !providers.samlLogin;

		return this.views.render(
			'login',
			{
				layout: { title: 'Sign in' },
				...fields,
				...providers,
				...(missingProvider
					? {
							errors: {
								form: 'Enterprise sign-in is unavailable at this address. Use your workspace sign-in URL or contact your administrator.',
							},
						}
					: {}),
			},
			{ request, status: missingProvider ? 403 : status },
		);
	}

	readonly showLogin: BusinessRouteHandler = (request, ports) =>
		this.renderLogin(request, ports.established.tenant.id, {
			errors: this.loginErrors(request),
			email: '',
			password: '',
		});

	readonly login: BusinessRouteHandler = async (request, ports) => {
		const { fields } = await parseFormBody(request);

		const input = validateFields(fields, parseLoginCredentials);

		const email = fields.email?.slice(0, 254) ?? '';

		const { id } = ports.established.tenant;

		if (!input.valid) {
			return this.renderLogin(request, id, { errors: input.errors, email }, 422);
		}

		const outcome = await this.authServices.workflows.signInBrowser(ports, request, input.data);

		if (outcome.status === 'denied') {
			return this.renderLogin(
				request,
				id,
				{ errors: { email: 'These credentials do not match our records.' }, email },
				422,
			);
		}

		return outcome.response;
	};

	readonly showRegistration: BusinessRouteHandler = async (request, ports) => {
		const { authServices, views } = this;

		if (
			!authServices.config.registrationEnabled ||
			authServices.config.enterpriseSsoRequired(ports.established.tenant.id)
		) {
			return new Response('Not found', { status: 404 });
		}

		return views.render(
			'register',
			{
				layout: { title: 'Create account' },
				errors: {},
				name: '',
				email: '',
				password: '',
				passwordHelp: newPasswordHelp,
			},
			{ request },
		);
	};

	readonly register: BusinessRouteHandler = async (request, ports) => {
		const { authServices, views } = this;

		if (
			!authServices.config.registrationEnabled ||
			authServices.config.enterpriseSsoRequired(ports.established.tenant.id)
		) {
			return new Response('Not found', { status: 404 });
		}

		const { fields } = await parseFormBody(request);

		const input = validateFields(fields, parseRegisterCredentials);

		if (!input.valid) {
			return views.render(
				'register',
				{
					layout: { title: 'Create account' },
					errors: input.errors,
					name: fields.name?.slice(0, 200) ?? '',
					email: fields.email?.slice(0, 254) ?? '',
					passwordHelp: newPasswordHelp,
				},
				{ request, status: 422 },
			);
		}

		// The response is the same whether or not the email was taken.
		await authServices.workflows.register(
			ports,
			input.data,
			this.options.emailVerification ? { verificationLink: '/email/verify' } : undefined,
		);

		return flashResponse(
			redirectTo('/login'),
			{ level: 'success', message: 'If that email is available, continue from the sign-in page.' },
			authServices.flash,
		);
	};

	readonly registrationThrottled: BusinessRouteHandler = async (request) => {
		const { views } = this;

		return views.render(
			'register',
			{
				layout: { title: 'Create account' },
				errors: { form: 'Too many registration attempts. Try again shortly.' },
				name: '',
				email: '',
				password: '',
				passwordHelp: newPasswordHelp,
			},
			{ request, status: 429 },
		);
	};

	readonly showForgotPassword: BusinessRouteHandler = async (request) => {
		const { views } = this;

		return views.render(
			'forgot-password',
			{ layout: { title: 'Forgot password' }, errors: {}, email: '' },
			{ request },
		);
	};

	readonly forgotPassword: BusinessRouteHandler = async (request, ports) => {
		const { authServices, views } = this;

		const { fields } = await parseFormBody(request);

		const input = validateFields(fields, parseForgotPasswordEmail);

		if (!input.valid) {
			return views.render(
				'forgot-password',
				{
					layout: { title: 'Forgot password' },
					errors: input.errors,
					email: fields.email?.slice(0, 254) ?? '',
				},
				{ request, status: 422 },
			);
		}

		const outcome = await authServices.workflows.requestPasswordReset(ports, request, input.data, {
			link: '/reset-password',
		});

		if (outcome.status === 'refused') {
			return outcome.response;
		}

		return flashResponse(
			redirectTo('/forgot-password'),
			{
				level: 'success',
				message: 'If that account exists, a reset link is on its way.',
			},
			authServices.flash,
		);
	};

	private renderResetPassword(
		request: Request,
		url: URL,
		email: string,
		errors: Record<string, string> = {},
		status = 200,
	) {
		return this.views.render(
			'reset-password',
			{
				layout: { title: 'Reset password' },
				errors,
				password: '',
				passwordHelp: newPasswordHelp,
				email,
				action: url.pathname + url.search,
			},
			{ request, status },
		);
	}

	readonly showResetPassword: BusinessRouteHandler = (request) => {
		const url = new URL(request.url);

		return this.renderResetPassword(request, url, url.searchParams.get('email') ?? '');
	};

	readonly resetPassword: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const { fields } = await parseFormBody(request);

		const url = new URL(request.url);

		const email = url.searchParams.get('email') ?? fields.email ?? '';

		const outcome = await authServices.workflows.resetPassword(ports, request, {
			email,
			password: fields.password ?? '',
		});

		if (outcome.status === 'refused') {
			return outcome.response;
		}

		if (outcome.status === 'invalid') {
			return this.renderResetPassword(
				request,
				url,
				email,
				{ form: 'Invalid or expired reset link.' },
				403,
			);
		}

		if (outcome.status === 'invalid-password') {
			return this.renderResetPassword(request, url, email, { password: newPasswordHelp }, 422);
		}

		return flashResponse(
			redirectTo('/login'),
			{ level: 'success', message: 'Password updated. Sign in.' },
			authServices.flash,
		);
	};

	readonly logout: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const { credentialSource } = await ports.auth.resolveWithSource(request);

		if (credentialSource !== 'session') {
			throw new UnauthorizedError('Browser session authentication is required.');
		}

		return authServices.workflows.signOutBrowser(ports, request, '/');
	};

	readonly showMfaChallenge: BusinessRouteHandler = async (request, ports) => {
		const { authServices, views } = this;

		if (!(await authServices.workflows.hasPendingMfa(ports, request))) {
			return redirectTo('/login');
		}

		return views.render(
			'mfa-challenge',
			{ layout: { title: 'MFA' }, errors: {}, code: '' },
			{ request },
		);
	};

	readonly completeMfaChallenge: BusinessRouteHandler = async (request, ports) => {
		const { authServices, views } = this;

		const { fields } = await parseFormBody(request);

		const outcome = await authServices.workflows.completeMfaChallenge(
			ports,
			request,
			fields.code ?? '',
		);

		if (outcome.status === 'invalid-code') {
			return views.render(
				'mfa-challenge',
				{ layout: { title: 'MFA' }, errors: { code: 'That code is not valid.' }, code: '' },
				{ request, status: 422 },
			);
		}

		return outcome.response;
	};

	/** An account without a password confirms by signing in again with its identity provider. */
	private async renderPasswordConfirmation(
		request: Request,
		ports: Parameters<BusinessRouteHandler>[1],
		errors: Record<string, string> = {},
		status?: number,
	) {
		const { authServices, views } = this;

		const user = await ports.auth.requireUser(request);

		const record = await authServices.accounts.directory(ports).findByIdOrThrow(Number(user.id));

		return views.render(
			'confirm-password',
			{
				layout: { title: 'Confirm password' },
				errors,
				password: '',
				...(record.password
					? {}
					: { passwordless: true, ...this.loginProviders(request, ports.established.tenant.id) }),
			},
			{ request, status },
		);
	}

	readonly showPasswordConfirmation: BusinessRouteHandler = (request, ports) =>
		this.renderPasswordConfirmation(request, ports);

	readonly confirmPassword: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.user(request);

		if (!user) {
			return redirectTo('/login');
		}

		const { fields } = await parseFormBody(request);

		const outcome = await authServices.workflows.confirmPassword(
			ports,
			request,
			user,
			fields.password ?? '',
		);

		switch (outcome.status) {
			case 'refused':
				return outcome.response;
			// A page has no header to keep a token proof in.
			case 'issued':
			case 'changed':
				return redirectTo('/login');
			case 'incorrect':
				return this.renderPasswordConfirmation(
					request,
					ports,
					{ password: 'That password is not correct.' },
					422,
				);
		}

		const confirmed = redirectTo(
			sanitizeInternalPath(
				new URL(request.url).searchParams.get('redirect') ?? '/account/mfa',
				'/account/mfa',
			),
		);

		confirmed.headers.append('set-cookie', outcome.setCookie);

		return confirmed;
	};

	private async renderMfaSetup(
		request: Request,
		ports: Parameters<BusinessRouteHandler>[1],
		error?: string,
	) {
		const { authServices, views } = this;

		const { setCookie, ...proposal } = await authServices.workflows.beginMfaEnrollment(
			ports,
			await ports.auth.requireUser(request),
			request,
		);

		const errors: Record<string, string> = error === undefined ? {} : { code: error };

		const response = await views.render(
			'mfa-setup',
			{ layout: { title: 'MFA' }, errors, ...proposal },
			{ request, status: error === undefined ? undefined : 422 },
		);

		if (setCookie) {
			response.headers.append('set-cookie', setCookie);
		}

		return response;
	}

	readonly showMfaSetup: BusinessRouteHandler = (request, ports) =>
		this.renderMfaSetup(request, ports);

	readonly enrollMfa: BusinessRouteHandler = async (request, ports) => {
		const { authServices, views } = this;

		const user = await ports.auth.user(request);

		if (!user) {
			return redirectTo('/login');
		}

		const { fields } = await parseFormBody(request);

		if (fields.cancel) {
			const cancelled = redirectTo('/');

			cancelled.headers.append('set-cookie', authServices.workflows.discardMfaProposal());

			return cancelled;
		}

		const outcome = await authServices.workflows.enrollMfa(ports, request, user, {
			setupToken: fields.setupToken ?? '',
			code: fields.code ?? '',
		});

		switch (outcome.status) {
			case 'refused':
				return outcome.response;
			case 'unconfirmed':
				return redirectTo('/confirm-password');
			case 'already-enrolled':
				return redirectTo('/account/mfa');
			case 'invalid-code':
				return this.renderMfaSetup(
					request,
					ports,
					'Could not confirm that code. Check the current code and try again.',
				);
			case 'invalid-setup':
				return this.renderMfaSetup(
					request,
					ports,
					'This setup expired. Scan the new code below and enter the code it shows.',
				);
			case 'enrolled': {
				const render = async () => {
					const response = await views.render(
						'mfa-setup',
						{
							layout: { title: 'MFA' },
							errors: {},
							mfaEnabled: true,
							recoveryCodes: outcome.recoveryCodes,
							recoveryCodesRemaining: outcome.recoveryCodes.length,
						},
						{ request },
					);

					response.headers.append('set-cookie', authServices.workflows.discardMfaProposal());

					if (outcome.setCookie) {
						response.headers.append('set-cookie', outcome.setCookie);
					}

					return response;
				};

				return outcome.setCookie ? authServices.workflows.rotateBrowserCsrf(render) : render();
			}
		}
	};
}
