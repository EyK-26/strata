import {
	clearIntendedUrlCookie,
	createIntendedUrlCookieFromRequest,
	readIntendedUrl,
} from '#core/auth/intendedUrlCookie';
import { NotFoundError, UnauthorizedError, ValidationError } from '#core/errors/http';
import { flashResponse } from '#core/http/flashSession';
import { parseFormBody } from '#core/http/parseFormBody';
import { sanitizeInternalPath } from '#core/http/safeInternalPath';
import { assertValidSignature } from '#core/http/signedUrl';
import { normalizeFieldErrors } from '#core/http/webErrorResponse';
import type { ViewRenderer } from '#core/view/index';

import type { BusinessRouteHandler } from '../persistenceContracts';

import type { AccountPersistence } from './accountDirectory';
import type { LinkedInvitation } from './accountInvitations';
import {
	parseForgotPasswordEmail,
	parseLoginCredentials,
	parseRegisterCredentials,
} from './accountWorkflows';
import type { AccountConfig, AccountServices } from './accounts';
import { passkeyOrigin } from './passkeyOrigin';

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

interface AccountWebControllerOptions {
	/** With workspaces, a link is signed for the one it was made in. */
	readonly rls?: boolean;
	/** Send verification links when registering an account. */
	readonly emailVerification?: boolean;
	/** Offer passkeys on the sign-in page. */
	readonly passkeys?: boolean;
	/** Display configured, enabled login providers. */
	readonly github?: boolean;
	readonly oidc?: boolean;
	readonly saml?: boolean;
}

type AccountWebServices = Required<
	Pick<AccountServices<AccountConfig>, 'config' | 'workflows' | 'flash' | 'intendedUrl'>
> & {
	readonly accounts: {
		directory(ports: AccountPersistence): {
			findByIdOrThrow(id: number): Promise<{ readonly password?: string | null }>;
		};
	};
};

/** The application's pages under `resources/js/pages/auth`, by file name. */
export interface AccountViews {
	render(
		name: string,
		data: object,
		options: Parameters<ViewRenderer['render']>[2],
	): Promise<Response>;
}

/** What a shown page says, besides its data. */
interface Shown {
	readonly request: Request;
	readonly title: string;
	readonly status?: number;
	/** What `useForm` shows: the messages of each field, `form` for the form as a whole. */
	readonly errors?: Readonly<Record<string, string | readonly string[]>>;
	/** What was typed, never a password or a code. */
	readonly old?: Readonly<Record<string, string>>;
}

/** Browser account actions rendered by the application's auth views. */
export class AccountWebController {
	constructor(
		protected readonly authServices: AccountWebServices,
		protected readonly views: AccountViews,
		private readonly options: AccountWebControllerOptions = {},
	) {}

	/** Errors and old input reach the page's form as a refused post's do, never as page data. */
	protected show(name: string, data: object, { request, title, status, errors, old }: Shown) {
		const url = new URL(request.url);

		return this.views.render(name, data, {
			request,
			status,
			layout: { title },
			form:
				errors && Object.keys(errors).length
					? {
							posted: { verb: 'POST', action: `${url.pathname}${url.search}` },
							errors: Object.fromEntries(
								Object.entries(errors).map(([field, messages]) => [field, [messages].flat()]),
							),
							old: old ?? {},
						}
					: undefined,
		});
	}

	/** Remembers this page, so that signing in next comes back to it. */
	private returningHere(request: Request, response: Response): Response {
		const intended = createIntendedUrlCookieFromRequest(request, this.authServices.intendedUrl);

		if (intended) {
			response.headers.append('set-cookie', intended);
		}

		return response;
	}

	private loginErrors(request: Request): Record<string, string> {
		return (this.options.oidc || this.options.saml) &&
			new URL(request.url).searchParams.get('sso_error') === '1'
			? { form: 'Enterprise sign-in did not complete. Try again or contact your administrator.' }
			: {};
	}

	private loginProviders(request: Request, tenantId: number) {
		const { config } = this.authServices;

		const enterpriseSsoRequired = config.enterpriseSsoRequired(tenantId);

		const providers: { label: string; href: string }[] = [];

		if (
			this.options.github &&
			!enterpriseSsoRequired &&
			config.oauthEnabled &&
			config.github.clientId &&
			config.github.clientSecret
		) {
			providers.push({ label: 'Sign in with GitHub', href: '/auth/github' });
		}

		if (this.options.oidc && config.enterpriseLoginAllowed(request, tenantId, 'oidc')) {
			providers.push({ label: 'Sign in with OIDC', href: '/auth/oidc' });
		}

		if (this.options.saml && config.enterpriseLoginAllowed(request, tenantId, 'saml')) {
			providers.push({ label: 'Sign in with SAML', href: '/auth/saml' });
		}

		return { enterpriseSsoRequired, providers };
	}

	readonly verifyEmail: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const url = new URL(request.url);

		const page = { request, title: 'Verify email' };

		if (url.searchParams.get('signature')) {
			assertValidSignature(request, authServices.config.signatureSecret, {
				workspace: this.options.rls ? ports.established.tenant.id : undefined,
			});

			const outcome = await authServices.workflows.verifyEmail(ports, request);

			if (outcome.status === 'other-account') {
				const response = await this.show(
					'verify-email',
					{ otherAccount: true },
					{ ...page, status: 403 },
				);

				// Signing out leads to sign-in, and signing in comes back here.
				return this.returningHere(request, response);
			}

			if (outcome.status === 'changed') {
				return flashResponse(
					redirectTo('/login'),
					{ level: 'success', message: 'Your email is changed. Sign in with it.' },
					authServices.flash,
				);
			}

			if (outcome.status === 'invalid') {
				return flashResponse(
					redirectTo('/email/verify'),
					{
						level: 'error',
						message:
							'Invalid or expired verification link. If it was for a new address, change the address again.',
					},
					authServices.flash,
				);
			}

			const invited =
				this.options.rls === true &&
				(await authServices.workflows.workspaceInvitationState(
					ports,
					await ports.auth.requireUser(request),
				)) === 'invited';

			const next = readIntendedUrl(request, authServices.intendedUrl);

			const response = redirectTo(invited ? '/invitation' : (next ?? '/'));

			response.headers.append('set-cookie', clearIntendedUrlCookie(authServices.intendedUrl));

			return flashResponse(
				response,
				{ level: 'success', message: 'Email verified.' },
				authServices.flash,
			);
		}

		return this.show('verify-email', {}, page);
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
			{
				level: 'info',
				message: 'A link is on its way to your current address, unless it is verified already.',
			},
			authServices.flash,
		);
	};

	private renderLogin(
		request: Request,
		tenantId: number,
		refusal: Pick<Shown, 'status' | 'errors' | 'old'> = {},
	) {
		const providers = this.loginProviders(request, tenantId);

		// Where SSO is required, the enterprise providers are all there is.
		const missingProvider = providers.enterpriseSsoRequired && !providers.providers.length;

		return this.show(
			'login',
			{
				...providers,
				registrationEnabled: this.authServices.config.registrationEnabled,
				passkeys:
					this.options.passkeys === true &&
					passkeyOrigin(this.authServices.config.appUrl, request, this.options.rls === true) !==
						null,
			},
			{
				request,
				title: 'Sign in',
				...refusal,
				...(missingProvider
					? {
							status: 403,
							errors: {
								form: 'Enterprise sign-in is unavailable at this address. Use your workspace sign-in URL or contact your administrator.',
							},
						}
					: {}),
			},
		);
	}

	readonly showLogin: BusinessRouteHandler = (request, ports) =>
		this.renderLogin(request, ports.established.tenant.id, { errors: this.loginErrors(request) });

	readonly login: BusinessRouteHandler = async (request, ports) => {
		const fields = await parseFormBody(request);

		const input = validateFields(fields, parseLoginCredentials);

		const email = fields.email?.slice(0, 254) ?? '';

		const { id } = ports.established.tenant;

		if (!input.valid) {
			return this.renderLogin(request, id, { errors: input.errors, old: { email }, status: 422 });
		}

		const outcome = await this.authServices.workflows.signInBrowser(ports, request, input.data);

		if (outcome.status === 'denied') {
			return this.renderLogin(request, id, {
				errors: { email: 'These credentials do not match our records.' },
				old: { email },
				status: 422,
			});
		}

		return outcome.response;
	};

	private renderRegistration(
		request: Request,
		refusal: Pick<Shown, 'status' | 'errors' | 'old'> = {},
		invited?: { readonly email: string },
	) {
		return this.show('register', invited ? { email: invited.email } : {}, {
			request,
			title: 'Create account',
			...refusal,
		});
	}

	/**
	 * Runs `answer` with the invitation of the request's link. Not found where no sign-up is
	 * served; a link that opens nothing leads to the invitation page.
	 */
	private async signUp(
		request: Request,
		ports: Parameters<BusinessRouteHandler>[1],
		answer: (invited?: LinkedInvitation) => Response | Promise<Response>,
	) {
		const signUp = await this.authServices.workflows.registration(ports, request);

		if (!signUp) {
			throw new NotFoundError();
		}

		return signUp === 'closed' ? this.invitationPage(request) : answer(signUp.invitation);
	}

	/** The invitation page of the request's link. */
	private invitationPage(request: Request) {
		return redirectTo(`/invitation${new URL(request.url).search}`);
	}

	readonly showRegistration: BusinessRouteHandler = (request, ports) =>
		this.signUp(request, ports, (invited) =>
			invited?.registered
				? this.invitationPage(request)
				: this.renderRegistration(request, {}, invited),
		);

	readonly register: BusinessRouteHandler = (request, ports) =>
		this.signUp(request, ports, async (invited) => {
			const { authServices } = this;

			const fields = await parseFormBody(request);

			// An invitation decides the address: whatever the form says of it is ignored.
			const input = validateFields(
				invited ? { ...fields, email: invited.email } : fields,
				parseRegisterCredentials,
			);

			if (!input.valid) {
				return this.renderRegistration(
					request,
					{
						errors: input.errors,
						old: {
							name: fields.name?.slice(0, 200) ?? '',
							email: invited?.email ?? fields.email?.slice(0, 254) ?? '',
						},
						status: 422,
					},
					invited,
				);
			}

			if (invited) {
				const outcome = await authServices.workflows.registerInvited(ports, invited, input.data);

				if (outcome.status === 'duplicate') {
					return this.invitationPage(request);
				}

				const response = await authServices.workflows.signInRegistered(ports, request, outcome.id);

				// The invitation page may be the one to return to; its work is done.
				response.headers.set('location', '/');

				return flashResponse(
					response,
					{ level: 'success', message: 'You joined the workspace.' },
					authServices.flash,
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
				{
					level: 'success',
					message: this.options.emailVerification
						? 'If that email is available, we sent it a link to verify it.'
						: 'If that email is available, continue from the sign-in page.',
				},
				authServices.flash,
			);
		});

	readonly registrationThrottled: BusinessRouteHandler = (request, ports) =>
		this.signUp(request, ports, (invited) =>
			this.renderRegistration(
				request,
				{ errors: { form: 'Too many registration attempts. Try again shortly.' }, status: 429 },
				invited,
			),
		);

	private renderForgotPassword(
		request: Request,
		refusal: Pick<Shown, 'status' | 'errors' | 'old'> = {},
	) {
		return this.show('forgot-password', {}, { request, title: 'Forgot password', ...refusal });
	}

	readonly showForgotPassword: BusinessRouteHandler = async (request) =>
		this.renderForgotPassword(request);

	readonly forgotPassword: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const fields = await parseFormBody(request);

		const input = validateFields(fields, parseForgotPasswordEmail);

		if (!input.valid) {
			return this.renderForgotPassword(request, {
				errors: input.errors,
				old: { email: fields.email?.slice(0, 254) ?? '' },
				status: 422,
			});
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

	private renderResetPassword(request: Request, refusal: Pick<Shown, 'status' | 'errors'> = {}) {
		return this.show('reset-password', {}, { request, title: 'Reset password', ...refusal });
	}

	readonly showResetPassword: BusinessRouteHandler = (request) => this.renderResetPassword(request);

	readonly resetPassword: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const fields = await parseFormBody(request);

		// The signed link names the account, and the form posts to it with its query.
		const email = new URL(request.url).searchParams.get('email') ?? '';

		const outcome = await authServices.workflows.resetPassword(ports, request, {
			email,
			password: fields.password ?? '',
		});

		if (outcome.status === 'refused') {
			return outcome.response;
		}

		if (outcome.status === 'invalid') {
			return this.renderResetPassword(request, {
				errors: { form: 'Invalid or expired reset link.' },
				status: 403,
			});
		}

		if (outcome.status === 'invalid-password') {
			return this.renderResetPassword(request, {
				errors: { password: outcome.message },
				status: 422,
			});
		}

		return flashResponse(
			redirectTo('/login'),
			{ level: 'success', message: 'Password updated. Sign in.' },
			authServices.flash,
		);
	};

	/**
	 * Where the invitation mail leads. Signed out, its open link offers to create the account or
	 * to sign in; signed in, the account decides what the page says.
	 */
	readonly showInvitation: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const { id, slug: workspace } = ports.established.tenant;

		const user = await ports.auth.user(request);

		const invitation = await authServices.workflows.linkedInvitation(ports, request);

		const state = user
			? await authServices.workflows.workspaceInvitationState(ports, user, invitation)
			: 'signed-out';

		// What a signed-out holder of an open link is offered besides signing in.
		const offered =
			!user && typeof invitation === 'object'
				? {
						email: invitation.email,
						registered: invitation.registered,
						create: authServices.config.enterpriseSsoRequired(id)
							? undefined
							: `/register${new URL(request.url).search}`,
					}
				: undefined;

		const response = await this.show(
			'invitation',
			user
				? {
						state,
						workspace,
						email: user.email,
						emailVerification: this.options.emailVerification === true,
					}
				: { state, workspace, ...offered },
			{ request, title: 'Workspace invitation' },
		);

		// Signing in, also after signing out of the wrong account, comes back here.
		return state === 'member' || state === 'invited'
			? response
			: this.returningHere(request, response);
	};

	readonly acceptInvitation: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		if (!(await authServices.workflows.acceptWorkspaceInvitation(ports, request, user))) {
			return this.invitationPage(request);
		}

		return flashResponse(
			redirectTo('/'),
			{ level: 'success', message: 'You joined the workspace.' },
			authServices.flash,
		);
	};

	readonly logout: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const { credentialSource } = await ports.auth.resolveWithSource(request);

		if (credentialSource !== 'session') {
			throw new UnauthorizedError('Browser session authentication is required.');
		}

		return authServices.workflows.signOutBrowser(
			ports,
			request,
			// A page waiting to be returned to is shown again, or asks to sign in first.
			readIntendedUrl(request, authServices.intendedUrl) ?? '/',
		);
	};

	readonly showMfaChallenge: BusinessRouteHandler = async (request, ports) => {
		if (!(await this.authServices.workflows.hasPendingMfa(ports, request))) {
			return redirectTo('/login');
		}

		return this.show('mfa-challenge', {}, { request, title: 'MFA' });
	};

	readonly completeMfaChallenge: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const fields = await parseFormBody(request);

		const outcome = await authServices.workflows.completeMfaChallenge(
			ports,
			request,
			fields.code ?? '',
		);

		if (outcome.status === 'invalid-code') {
			return this.show(
				'mfa-challenge',
				{},
				{ request, title: 'MFA', errors: { code: 'That code is not valid.' }, status: 422 },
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
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const record = await authServices.accounts.directory(ports).findByIdOrThrow(Number(user.id));

		return this.show(
			'confirm-password',
			record.password
				? {}
				: { passwordless: true, ...this.loginProviders(request, ports.established.tenant.id) },
			{ request, title: 'Confirm password', errors, status },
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

		const fields = await parseFormBody(request);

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
		const { authServices } = this;

		const { setCookie, ...proposal } = await authServices.workflows.beginMfaEnrollment(
			ports,
			await ports.auth.requireUser(request),
			request,
		);

		const response = await this.show('mfa-setup', proposal, {
			request,
			title: 'MFA',
			...(error === undefined ? {} : { errors: { code: error }, status: 422 }),
		});

		if (setCookie) {
			response.headers.append('set-cookie', setCookie);
		}

		return response;
	}

	readonly showMfaSetup: BusinessRouteHandler = (request, ports) =>
		this.renderMfaSetup(request, ports);

	readonly enrollMfa: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.user(request);

		if (!user) {
			return redirectTo('/login');
		}

		const fields = await parseFormBody(request);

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
					const response = await this.show(
						'mfa-setup',
						{
							mfaEnabled: true,
							recoveryCodes: outcome.recoveryCodes,
							recoveryCodesRemaining: outcome.recoveryCodes.length,
						},
						{ request, title: 'MFA' },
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
