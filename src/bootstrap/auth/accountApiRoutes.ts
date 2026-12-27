import type { AppRouteDeclarations } from '#core/contracts/di';
/**
 * The account JSON API and the routes that sit beside it (workspace membership, SCIM). Which
 * endpoints exist, and every security option on them, follows from the auth configuration.
 */
import type {
	OpenApiParameter,
	OpenApiResponse,
	OpenApiSchema,
} from '#core/openapi/registeredRoute';

import type { createHttpKernel } from '../httpKernel';
import { compileRouteMap } from '../routeCompiler';

import {
	AccountApiController,
	accountOkResponse,
	csrfResponse,
	issuedApiToken,
} from './accountApiController';
import type { AccountRouteFeatures } from './accountRoutes';
import { accountRequestContracts } from './accountWorkflows';
import type { AccountConfig, AccountServices } from './accounts';

type Kernel = ReturnType<typeof createHttpKernel>;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const setCookieHeader = { 'Set-Cookie': { schema: { type: 'string' } } } as const;

const proofSchema: OpenApiSchema = {
	type: 'object',
	required: ['confirmation', 'expiresAt'],
	properties: {
		confirmation: { type: 'string' },
		expiresAt: { type: 'string', format: 'date-time' },
	},
};

function jsonContent(schema: OpenApiSchema): OpenApiResponse['content'] {
	return { 'application/json': { schema } };
}

export function accountApiRoutes(
	kernel: Kernel,
	services: AccountServices<AccountConfig>,
	features: AccountRouteFeatures,
): AppRouteDeclarations {
	const { cookie, token, htmlAuth, rls, mfa, emailVerification } = features;

	const controller = new AccountApiController(services, {
		browserLinks: htmlAuth,
		rls,
		emailVerification,
	});

	// A token credential authenticates these; a cookie app keeps them to the browser session.
	const tokenIdentity = cookie ? {} : { token: 'identity' as const };

	const query = (name: string, description: string, required = true): OpenApiParameter => ({
		in: 'query',
		name,
		required,
		description,
		schema: { type: 'string' },
	});

	const linkToken = query('token', 'Token from the issued link.');

	// The query of an invitation link, which these routes take with or without one.
	const invitationParameters = (note: string) => [
		query('invitation', `From the invitation link. ${note}`, false),
		query('signature', 'From the invitation link.', false),
		{
			...query('expires', 'From the invitation link.', false),
			schema: { type: 'integer' as const },
		},
	];

	// A cookie app with bearer authentication can also admit HTTP Basic on its account routes,
	// which refuse API tokens: a Basic client confirms with the header, a browser with a cookie.
	const basicBesideCookie = cookie && token;

	const confirmationParameters: { parameters?: OpenApiParameter[] } =
		!cookie || basicBesideCookie
			? {
					parameters: [
						{
							in: 'header',
							name: 'X-Password-Confirmation',
							required: !cookie,
							description: `Proof from POST /api/v1/auth/confirm-password.${cookie ? ' HTTP Basic clients only; a browser sends its cookie.' : ''}`,
							schema: { type: 'string' },
						},
					],
				}
			: {};

	let confirmationResponse: OpenApiResponse = {
		description: 'Proof to send as X-Password-Confirmation',
		content: jsonContent(proofSchema),
	};

	if (basicBesideCookie) {
		confirmationResponse = {
			description:
				'Browser session: a confirmation cookie. HTTP Basic: a proof to send as X-Password-Confirmation.',
			headers: setCookieHeader,
			content: jsonContent({
				oneOf: [
					{
						type: 'object',
						required: ['ok'],
						properties: { ok: { const: true } },
						additionalProperties: false,
					},
					proofSchema,
				],
			}),
		};
	} else if (cookie) {
		confirmationResponse = {
			description: 'Password confirmation recorded',
			headers: setCookieHeader,
		};
	}

	const recoveryCodes = { type: 'array', items: { type: 'string' } } as const;

	const changeCredential = (credential: 'Email' | 'Password') =>
		kernel.route(controller[`change${credential}`], {
			auth: 'required',
			identity: true,
			token: 'identity',
			openApi: {
				summary: `Change the account ${credential.toLowerCase()}`,
				body: controller.requestContracts[`change${credential}`],
				resource: accountOkResponse,
				responses: {
					403: { description: 'Could not confirm the current password' },
					409: {
						description:
							credential === 'Email'
								? 'Email address already in use or the account changed'
								: 'Account changed',
					},
					429: { description: 'Too many confirmation attempts' },
				},
			},
		});

	const routes: Mutable<AppRouteDeclarations> = {
		'/api/v1/auth/credentials': {
			POST: kernel.route(controller.manageCredentials, {
				auth: 'required',
				identity: true,
				...tokenIdentity,
				openApi: {
					summary: 'List or revoke account credentials',
					body: controller.requestContracts.credentials,
					credentialSources: [cookie ? 'session' : 'bearer'],
					responses: {
						200: {
							description: 'Available devices and API tokens',
							content: jsonContent({
								type: 'object',
								properties: {
									...(cookie ? { devices: { type: 'array', items: { type: 'object' } } } : {}),
									...(token ? { tokens: { type: 'array', items: { type: 'object' } } } : {}),
								},
							}),
						},
						403: { description: 'Unsupported credential or password confirmation required' },
						429: { description: 'Too many confirmation attempts' },
					},
				},
			}),
		},
		'/api/v1/auth/name': {
			PATCH: kernel.route(controller.changeName, {
				auth: 'required',
				identity: true,
				token: 'identity',
				openApi: {
					summary: 'Change the account name',
					body: controller.requestContracts.changeName,
					resource: accountOkResponse,
					responses: { 409: { description: 'Account changed' } },
				},
			}),
		},
		'/api/v1/auth/email': { PATCH: changeCredential('Email') },
		'/api/v1/auth/password': { PATCH: changeCredential('Password') },
		'/api/v1/auth/register': {
			POST: kernel.route(controller.register, {
				throttle: 'register',
				identity: true,
				openApi: {
					summary: 'Register an account',
					...(rls
						? { parameters: invitationParameters('The invited address replaces `email`.') }
						: {}),
					body: accountRequestContracts.register,
					resource: accountOkResponse,
					status: 201,
					responses: {
						201: { description: 'Registration request accepted' },
						404: { description: 'Password registration is unavailable' },
						409: { description: 'An invited address that already has an account' },
					},
				},
			}),
		},
		'/api/v1/auth/forgot-password': {
			POST: kernel.route(controller.forgotPassword, {
				identity: true,
				openApi: {
					summary: 'Request a password reset',
					body: accountRequestContracts.forgotPassword,
					resource: accountOkResponse,
					responses: { 429: { description: 'Too many recovery attempts' } },
				},
			}),
		},
		'/api/v1/auth/reset-password': {
			POST: kernel.route(controller.resetPassword, {
				signed: [htmlAuth ? '/reset-password' : '/api/v1/auth/reset-password'],
				identity: true,
				openApi: {
					summary: 'Complete a password reset',
					parameters: [
						linkToken,
						{
							...query('email', 'Email from the issued link.'),
							schema: { type: 'string', format: 'email' },
						},
					],
					body: accountRequestContracts.resetPassword,
					resource: accountOkResponse,
					responses: {
						403: { description: 'Invalid or expired reset link' },
						429: { description: 'Too many recovery attempts' },
					},
				},
			}),
		},
	};

	if (cookie) {
		routes['/api/v1/auth/csrf'] = {
			GET: kernel.route(controller.csrf, {
				identity: true,
				openApi: { summary: 'Fetch a browser CSRF token', resource: csrfResponse },
			}),
		};
		routes['/api/v1/auth/login'] = {
			POST: kernel.route(controller.loginWithCookie, {
				identity: true,
				openApi: {
					summary: 'Sign in with a browser session',
					body: accountRequestContracts.login,
					resource: accountOkResponse,
					responses: {
						200: {
							description: 'Session and refreshed CSRF cookies issued',
							headers: setCookieHeader,
						},
						401: { description: 'Additional authentication required' },
						429: { description: 'Too many authentication attempts' },
					},
				},
			}),
		};
	}

	const showUser = () =>
		kernel.route(controller.showUser, {
			auth: 'required',
			identity: true,
			...(token ? { token: 'identity' as const } : {}),
			openApi: { summary: 'Read the current account', resource: controller.accountProfile },
		});

	routes['/api/v1/auth/me'] = { GET: showUser() };

	if (token) {
		routes[cookie ? '/api/v1/auth/tokens' : '/api/v1/auth/login'] = {
			POST: kernel.route(controller.loginWithToken, {
				identity: true,
				openApi: {
					summary: 'Issue an API token',
					body: accountRequestContracts.token,
					resource: issuedApiToken,
					responses: {
						401: { description: 'Additional authentication required' },
						403: { description: 'Active workspace membership required' },
						429: { description: 'Too many authentication attempts' },
					},
				},
			}),
		};
		routes['/api/user'] = { GET: showUser() };
		routes['/api/v1/auth/logout'] = {
			POST: kernel.route(controller.logoutBearer, {
				identity: true,
				token: 'identity',
				openApi: { summary: 'Sign out the current credential', resource: accountOkResponse },
			}),
		};
	} else {
		routes['/api/v1/auth/logout'] = {
			POST: kernel.route(controller.logoutCookie, {
				identity: true,
				openApi: {
					summary: 'Sign out the browser session',
					resource: accountOkResponse,
					responses: { 200: { description: 'Session signed out', headers: setCookieHeader } },
				},
			}),
		};
	}

	if (emailVerification) {
		routes['/api/v1/auth/verify-email'] = {
			POST: kernel.route(controller.verifyEmail, {
				auth: 'required',
				signed: [htmlAuth ? '/email/verify' : '/api/v1/auth/verify-email'],
				identity: true,
				token: 'identity',
				openApi: {
					summary: 'Verify the account email',
					parameters: [
						linkToken,
						query('id', 'Account from the issued link.'),
						query('address', 'Address proof from the issued link.'),
					],
					resource: accountOkResponse,
					responses: { 403: { description: 'Invalid or expired verification link' } },
				},
			}),
		};
		routes['/api/v1/auth/verification-notification'] = {
			POST: kernel.route(controller.sendVerification, {
				auth: 'required',
				identity: true,
				token: 'identity',
				openApi: {
					summary: 'Request another verification link',
					resource: accountOkResponse,
					responses: {
						429: { description: 'Too many verification requests' },
						503: { description: 'Mail delivery unavailable' },
					},
				},
			}),
		};
	}

	if (mfa) {
		routes['/api/v1/auth/confirm-password'] = {
			POST: kernel.route(controller.confirmPassword, {
				auth: 'verified',
				identity: true,
				...tokenIdentity,
				openApi: {
					summary: 'Confirm the current account password',
					body: controller.requestContracts.confirmPassword,
					...(cookie && !token ? { resource: accountOkResponse } : {}),
					responses: {
						200: confirmationResponse,
						409: { description: 'Account changed' },
						429: { description: 'Too many confirmation attempts' },
					},
				},
			}),
		};
		routes['/api/v1/auth/mfa'] = {
			GET: kernel.route(controller.showMfaSetup, {
				auth: 'verified',
				passwordConfirm: true,
				identity: true,
				...tokenIdentity,
				openApi: {
					summary: 'Read authenticator setup',
					...confirmationParameters,
					responses: {
						200: {
							description: 'Authenticator state and enrollment proposal',
							content: jsonContent({
								type: 'object',
								required: [
									'mfaEnabled',
									'recoveryCodesRemaining',
									'secret',
									'otpauth',
									'setupToken',
								],
								properties: {
									mfaEnabled: { type: 'boolean' },
									recoveryCodesRemaining: { type: 'integer', minimum: 0 },
									secret: { type: 'string' },
									otpauth: { type: 'string' },
									setupToken: { type: 'string' },
								},
							}),
						},
					},
				},
			}),
			POST: kernel.route(controller.enrollMfa, {
				auth: 'verified',
				passwordConfirm: true,
				identity: true,
				...tokenIdentity,
				openApi: {
					summary: 'Enroll an authenticator',
					body: controller.requestContracts.enrollMfa,
					...confirmationParameters,
					responses: {
						200: {
							description: 'Recovery codes and a replacement credential',
							...(cookie ? { headers: setCookieHeader } : {}),
							content: jsonContent({
								type: 'object',
								required: ['recoveryCodes', ...(cookie ? [] : ['token', 'expires_at'])],
								properties: {
									recoveryCodes,
									...(cookie
										? {}
										: {
												token: { type: 'string' },
												expires_at: { type: 'string', format: 'date-time' },
											}),
								},
							}),
						},
						409: {
							description: 'An authenticator is already enrolled or the account changed',
						},
						429: { description: 'Too many enrollment attempts' },
					},
				},
			}),
		};
		routes['/api/v1/auth/mfa/management'] = {
			POST: kernel.route(controller.manageMfa, {
				auth: 'verified',
				identity: true,
				...tokenIdentity,
				openApi: {
					summary: 'Regenerate recovery codes or disable the authenticator',
					body: controller.requestContracts.manageMfa,
					responses: {
						200: {
							description: 'Updated MFA configuration',
							content: jsonContent({
								type: 'object',
								required: ['recoveryCodes'],
								properties: { recoveryCodes },
							}),
						},
						409: { description: 'Account changed' },
						423: { description: 'Confirmation required' },
						429: { description: 'Too many confirmation attempts' },
					},
				},
			}),
		};
	}

	if (rls) {
		Object.assign(
			routes,
			workspaceRoutes(kernel, controller, invitationParameters('It verifies its own address.')),
		);
	}

	return routes;
}

function workspaceRoutes(
	kernel: Kernel,
	controller: AccountApiController,
	invitation: OpenApiParameter[],
): AppRouteDeclarations {
	const dateTime = { type: 'string', format: 'date-time' } as const;

	return {
		'/api/v1/workspace/invitations': {
			GET: kernel.route(controller.listWorkspaceInvitations, {
				auth: 'verified',
				ability: 'workspace:manage',
				openApi: {
					summary: 'List pending workspace invitations',
					responses: {
						200: {
							description: 'Invitations that can still be accepted',
							content: jsonContent({
								type: 'object',
								properties: {
									invitations: {
										type: 'array',
										items: {
											type: 'object',
											properties: {
												id: { type: 'string', format: 'uuid' },
												email: {
													type: ['string', 'null'],
													format: 'email',
													description: 'Null when the current keys cannot read the address.',
												},
												role: { type: 'string', enum: ['admin', 'member'] },
												invitedAt: dateTime,
												expiresAt: dateTime,
											},
											required: ['id', 'email', 'role', 'invitedAt', 'expiresAt'],
										},
									},
								},
								required: ['invitations'],
							}),
						},
					},
				},
			}),
		},
		'/api/v1/workspace/memberships': {
			POST: kernel.route(controller.changeWorkspaceMember, {
				auth: 'verified',
				ability: 'workspace:manage',
				openApi: {
					summary: 'Change a workspace membership',
					body: controller.requestContracts.changeWorkspaceMember,
					resource: accountOkResponse,
					responses: {
						202: {
							description: 'Invitation recorded, whether or not the email has an account',
						},
						404: { description: 'No applicable membership change' },
						429: { description: 'Too many invitations for this workspace' },
					},
				},
			}),
		},
		'/api/v1/auth/workspace-invitation': {
			POST: kernel.route(controller.acceptWorkspaceInvitation, {
				// An unverified account may accept with the link of its own address.
				auth: 'required',
				identity: true,
				token: 'identity',
				openApi: {
					summary: 'Accept a workspace invitation',
					parameters: invitation,
					resource: accountOkResponse,
					responses: {
						403: { description: 'The account is not verified' },
						404: { description: 'No pending invitation' },
					},
				},
			}),
		},
	};
}

/** The SCIM 2.0 mounting points; the framework's SCIM handler owns request processing. */
export function scimRoutes(
	kernel: Kernel,
	services: AccountServices<AccountConfig>,
): AppRouteDeclarations {
	const { scim: handler } = services;

	if (!handler) {
		throw new TypeError('SCIM routes need the SCIM account service.');
	}

	const scim = [
		kernel.scimThrottle({
			namespace: services.config.throttleNamespace,
			resolveTenant: services.config.scimTenantForToken,
			maxAttempts: 120,
			decaySeconds: 60,
		}),
	];

	const dispatch = kernel.route(handler, { scim, csrf: 'exempt' });

	return compileRouteMap(
		{
			'/scim/v2/ServiceProviderConfig': { GET: dispatch },
			'/scim/v2/Schemas': { GET: dispatch },
			'/scim/v2/Schemas/:id': { GET: dispatch },
			'/scim/v2/ResourceTypes': { GET: dispatch },
			'/scim/v2/ResourceTypes/:id': { GET: dispatch },
			'/scim/v2/Users': { GET: dispatch, POST: dispatch },
			'/scim/v2/Users/:id': { GET: dispatch, PUT: dispatch, PATCH: dispatch, DELETE: dispatch },
			'/scim/v2/*': dispatch,
			'/scim/v2': dispatch,
		},
		{ metadata: handler.openApi },
	);
}
