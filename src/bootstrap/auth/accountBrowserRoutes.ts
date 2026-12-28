import type { AppRouteDeclarations } from '#core/contracts/di';
/**
 * The browser account pages' routes and the single sign-on redirects. The pages themselves are
 * the application's: the controller renders `auth/<name>` through its view renderer.
 */
import type {
	OpenApiParameter,
	OpenApiResponse,
	OpenApiSchema,
} from '#core/openapi/registeredRoute';
import { redirectResponse } from '#core/view/htmlResponse';

import type { createHttpKernel } from '../httpKernel';
import type { BusinessRouteHandler } from '../persistenceContracts';

import type { AccountViews } from './accountPageController';
import type { AccountRouteFeatures } from './accountRoutes';
import { AccountSettingsController } from './accountSettingsController';
import { AccountWebController } from './accountWebController';
import type { AccountServices } from './accounts';
import { SingleSignOnController } from './enterpriseHttp';
import { MembersWebController } from './membersWebController';

type Kernel = ReturnType<typeof createHttpKernel>;

/** The page names the browser account routes render, for the features that are on. */
export function accountPages({
	rls,
	mfa,
	emailVerification,
}: AccountRouteFeatures): readonly string[] {
	return [
		'login',
		'register',
		'forgot-password',
		'reset-password',
		'account',
		...(rls ? ['invitation', 'members'] : []),
		...(emailVerification ? ['verify-email'] : []),
		...(mfa ? ['mfa-challenge', 'mfa-setup', 'confirm-password'] : []),
	];
}

export function accountBrowserRoutes(
	kernel: Kernel,
	services: AccountServices,
	features: AccountRouteFeatures,
	views: AccountViews,
): AppRouteDeclarations {
	const { flash } = services;

	if (!flash) {
		throw new TypeError('Browser account routes need flash messages.');
	}

	const { rls, mfa, emailVerification, passkeys, github, oidc, saml } = features;

	const controller = new AccountWebController({ ...services, flash }, views, {
		rls,
		emailVerification,
		passkeys,
		github,
		oidc,
		saml,
	});

	const settings = new AccountSettingsController({ ...services, flash }, views, {
		mfa,
		emailVerification,
	});

	const web: BoundRoute = (handler, options = {}) =>
		kernel.route(handler, { surface: 'web', ...options });

	// A refused form leaves its own path in the address bar, so reading it goes to the page.
	const toAccount = web(async () => redirectResponse('/account'), {
		auth: 'required',
		identity: true,
	});

	const routes: { -readonly [K in keyof AppRouteDeclarations]: AppRouteDeclarations[K] } = {
		'/login': {
			GET: web(controller.showLogin, { auth: 'guest' }),
			POST: web(controller.login, { identity: true }),
		},
		'/register': {
			GET: web(controller.showRegistration, { auth: 'guest', identity: true }),
			POST: web(controller.register, {
				throttle: 'register',
				onThrottled: controller.registrationThrottled,
				identity: true,
			}),
		},
		'/forgot-password': {
			GET: web(controller.showForgotPassword, { auth: 'guest' }),
			POST: web(controller.forgotPassword, { identity: true }),
		},
		'/reset-password': {
			GET: web(controller.showResetPassword, { signed: true, identity: true }),
			// The form posts to the page's own link.
			POST: web(controller.resetPassword, { signed: ['/reset-password'], identity: true }),
		},
		'/logout': { POST: web(controller.logout, { auth: 'required', identity: true }) },
		// Signed-in accounts of any kind, so these are no workspace's pages.
		'/account': {
			GET: web(settings.showAccount, { auth: 'required', identity: true }),
			POST: web(settings.changeName, { auth: 'required', identity: true, throttle: 'api' }),
		},
		'/account/email': {
			GET: toAccount,
			POST: web(settings.changeEmail, { auth: 'required', identity: true, throttle: 'api' }),
		},
		'/account/password': {
			GET: toAccount,
			POST: web(settings.changePassword, { auth: 'required', identity: true, throttle: 'api' }),
		},
	};

	if (rls) {
		const members = new MembersWebController({ ...services, flash }, views);

		// The rules of the JSON routes of the workspace's memberships.
		routes['/members'] = {
			GET: web(members.showMembers, { auth: 'verified', ability: 'workspace:manage' }),
			POST: web(members.changeMember, {
				auth: 'verified',
				ability: 'workspace:manage',
				throttle: 'api',
			}),
		};

		routes['/invitation'] = {
			GET: web(controller.showInvitation, { identity: true }),
			// An unverified account may accept with the link of its own address.
			POST: web(controller.acceptInvitation, { auth: 'required', identity: true }),
		};
	}

	if (emailVerification) {
		routes['/email/verify'] = {
			GET: web(controller.verifyEmail, { auth: 'required', identity: true }),
		};
		routes['/email/verification-notification'] = {
			POST: web(controller.sendVerification, { auth: 'required', identity: true }),
		};
	}

	if (mfa) {
		routes['/login/mfa'] = {
			GET: web(controller.showMfaChallenge, { auth: 'guest', identity: true }),
			POST: web(controller.completeMfaChallenge, { identity: true }),
		};
		routes['/confirm-password'] = {
			GET: web(controller.showPasswordConfirmation, { auth: 'verified', identity: true }),
			POST: web(controller.confirmPassword, { auth: 'verified', identity: true }),
		};
		routes['/account/mfa'] = {
			GET: web(controller.showMfaSetup, {
				auth: 'verified',
				passwordConfirm: true,
				identity: true,
			}),
			POST: web(controller.enrollMfa, { auth: 'verified', passwordConfirm: true, identity: true }),
		};
	}

	if (github || oidc || saml) {
		Object.assign(routes, singleSignOnRoutes(web, new SingleSignOnController(services), features));
	}

	return routes;
}

type BoundRoute = (
	handler: BusinessRouteHandler,
	options?: Omit<Parameters<Kernel['route']>[1] & object, 'surface'>,
) => ReturnType<Kernel['route']>;

const text: OpenApiSchema = { type: 'string' };

const setCookie = { 'Set-Cookie': { schema: text } };

const redirectResponses: Record<string, OpenApiResponse> = {
	302: {
		description: 'Redirect to the identity provider',
		headers: { Location: { schema: { type: 'string', format: 'uri' } }, ...setCookie },
	},
	404: { description: 'Provider unavailable for this account' },
};

const callbackResponses: Record<string, OpenApiResponse> = {
	302: { description: 'Sign-in completed', headers: { Location: { schema: text }, ...setCookie } },
	400: { description: 'Invalid provider response' },
	403: { description: 'Invalid state or account denied' },
	404: { description: 'Provider unavailable for this account' },
};

const oauthParameters: OpenApiParameter[] = [
	{ name: 'code', in: 'query', required: true, schema: text },
	{ name: 'state', in: 'query', required: true, schema: text },
];

const samlPostSchema: OpenApiSchema = {
	type: 'object',
	properties: { SAMLResponse: text, RelayState: text },
	required: ['SAMLResponse', 'RelayState'],
};

/** Redirects to the identity providers and their callbacks. */
function singleSignOnRoutes(
	route: BoundRoute,
	sso: SingleSignOnController,
	{ github, oidc, saml }: AccountRouteFeatures,
): AppRouteDeclarations {
	// The browser surface has no request limit of its own, and these reach a provider.
	const throttle = 'api';

	const start = (summary: string, unavailable?: string) => ({
		summary,
		responses: {
			...redirectResponses,
			...(unavailable ? { 503: { description: unavailable } } : {}),
		},
	});

	return {
		...(saml
			? {
					'/auth/saml': {
						GET: route(sso.startSaml, {
							throttle,
							identity: true,
							openApi: start('Start SAML sign-in', 'SAML sign-in unavailable'),
						}),
					},
					'/auth/saml/metadata': {
						GET: route(sso.samlMetadata, {
							throttle,
							openApi: {
								summary: 'Read SAML service provider metadata',
								responses: {
									200: {
										description: 'Service provider metadata',
										content: { 'application/samlmetadata+xml': { schema: text } },
									},
									404: { description: 'Provider unavailable' },
								},
							},
						}),
					},
					// The provider posts the response: the state cookie, not CSRF, binds it.
					'/auth/saml/acs': {
						POST: route(sso.completeSaml, {
							throttle,
							identity: true,
							csrf: 'exempt',
							openApi: {
								summary: 'Complete SAML sign-in',
								description:
									'The browser must retain the state cookie issued when sign-in started.',
								requestBody: {
									required: true,
									content: {
										'application/x-www-form-urlencoded': { schema: samlPostSchema },
										'multipart/form-data': { schema: samlPostSchema },
									},
								},
								responses: callbackResponses,
							},
						}),
					},
				}
			: {}),
		...(github
			? {
					'/auth/github': {
						GET: route(sso.startGitHub, {
							throttle,
							identity: true,
							openApi: start('Start GitHub sign-in'),
						}),
					},
					'/auth/github/callback': {
						GET: route(sso.completeGitHub, {
							throttle,
							identity: true,
							openApi: {
								summary: 'Complete GitHub sign-in',
								description: 'Retain the state cookie issued when sign-in started.',
								parameters: oauthParameters,
								responses: callbackResponses,
							},
						}),
					},
				}
			: {}),
		...(oidc
			? {
					'/auth/oidc': {
						GET: route(sso.startOidc, {
							throttle,
							identity: true,
							openApi: start('Start OIDC sign-in', 'OIDC sign-in unavailable'),
						}),
					},
					'/auth/oidc/callback': {
						GET: route(sso.completeOidc, {
							throttle,
							identity: true,
							openApi: {
								summary: 'Complete OIDC sign-in',
								description:
									'Retain the state cookie issued when sign-in started. The provider sends code on success and error on failure.',
								parameters: [
									...oauthParameters.map((parameter) => ({
										...parameter,
										required: parameter.name === 'state',
									})),
									{ name: 'error', in: 'query', schema: text },
								],
								responses: callbackResponses,
							},
						}),
					},
				}
			: {}),
	};
}
