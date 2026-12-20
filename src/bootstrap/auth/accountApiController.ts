import type { AuthUser } from '@getstrata/core/auth/authContext';
import type {
	AuthAccountLookup,
	AuthUserRecord,
} from '@getstrata/core/contracts/authUserDirectory';
import { ConflictError } from '@getstrata/core/errors/http';
import { type CsrfTokenOptions, resolveCsrfTokenForRequest } from '@getstrata/core/http/csrfToken';
import { defineJsonResource } from '@getstrata/core/http/resources';
import { privateJsonResponse } from '@getstrata/core/http/response';
import { parseJsonBody } from '@getstrata/core/http/validation';
import {
	required,
	stringRule,
	validateObject,
	type ValidationSchema,
} from '@getstrata/core/validation/rules';

import { changeWorkspaceMember, parseWorkspaceChange } from '../membershipService';
import type { BusinessRouteHandler, EstablishedRequest } from '../persistenceContracts';

import type { AccountPersistence } from './accountDirectory';
import type { AccountFlows, PasswordLoginDenial } from './accountFlows';
import {
	parseCredentialManagement,
	parseForgotPasswordEmail,
	parseLoginCredentials,
	parseRegisterCredentials,
	parseTokenCredentials,
} from './accountWorkflows';
import type { AccountRuntime } from './accounts';

const workspaceProfile = defineJsonResource<EstablishedRequest>()({
	id: { schema: { type: 'integer', minimum: 1 }, read: ({ tenant }) => tenant.id },
	slug: { schema: { type: 'string' }, read: ({ tenant }) => tenant.slug },
	role: {
		schema: { type: ['string', 'null'] },
		read: (request) => request.workspaceMembershipRole ?? null,
	},
	effectiveRole: {
		schema: { type: ['string', 'null'] },
		read: (request) => request.memberships[0]?.role ?? null,
	},
});

function accountProfileResource(workspace: boolean) {
	return defineJsonResource<{
		record: AuthUserRecord;
		user: AuthUser;
		established: EstablishedRequest;
	}>()({
		id: { schema: { type: 'integer', minimum: 1 }, read: ({ record }) => record.id },
		name: {
			schema: { type: ['string', 'null'] },
			read: ({ record }) => record.name ?? record.email ?? null,
		},
		email: {
			schema: { type: ['string', 'null'], format: 'email' },
			read: ({ record }) => record.email ?? null,
		},
		platformRole: { schema: { type: 'string' }, read: ({ record }) => record.role },
		abilities: {
			schema: { type: 'array', items: { type: 'string' } },
			read: ({ user }) => [...(user.abilities ?? [])],
		},
		...(workspace
			? {
					workspace: {
						schema: workspaceProfile.schema,
						read: ({ established }: { established: EstablishedRequest }) =>
							workspaceProfile(established),
					},
				}
			: {}),
	});
}

export const csrfResponse = defineJsonResource<string>()({
	token: { schema: { type: 'string' }, read: (token) => token },
});

export const issuedApiToken = defineJsonResource<{ token: string; expiresAt: Date }>()({
	token: { schema: { type: 'string' }, read: (outcome) => outcome.token },
	expires_at: {
		schema: { type: 'string', format: 'date-time' },
		read: (outcome) => outcome.expiresAt.toISOString(),
	},
});

function loginDenied(error: PasswordLoginDenial['error']): Response {
	if (error === 'invalid_credentials') {
		return privateJsonResponse({ error: 'Invalid credentials' }, { status: 422 });
	}

	return privateJsonResponse({ error }, { status: error === 'mfa_required' ? 401 : 422 });
}

export interface AccountApiControllerOptions {
	/** Issue signed links to the browser account pages when those pages are mounted. */
	readonly browserLinks?: boolean;
	/** Include the selected workspace in the current account resource. */
	readonly workspaceProfile?: boolean;
	/** Send verification links on registration and changes of email. */
	readonly emailVerification?: boolean;
}

interface AccountApiServices {
	readonly config: Pick<AccountRuntime, 'registrationEnabled' | 'enterpriseSsoRequired'>;
	readonly workflows: AccountFlows;
	readonly accounts: { directory(ports: AccountPersistence): AuthAccountLookup };
	readonly csrf?: CsrfTokenOptions;
}

/** JSON handlers for account workflows. Mount these using the account route policies. */
export class AccountApiController {
	readonly accountProfile;
	private readonly verificationLink: string;

	constructor(
		protected readonly authServices: AccountApiServices,
		private readonly options: AccountApiControllerOptions = {},
	) {
		this.accountProfile = accountProfileResource(Boolean(options.workspaceProfile));
		this.verificationLink = options.browserLinks ? '/email/verify' : '/api/v1/auth/verify-email';
	}

	private verificationOptions() {
		return this.options.emailVerification ? { verificationLink: this.verificationLink } : undefined;
	}

	private mfaPasswordRules(): ValidationSchema {
		return this.authServices.csrf ? {} : { password: [required(), stringRule()] };
	}

	private mfaPassword(fields: object) {
		return 'password' in fields ? { password: String(fields.password) } : {};
	}

	readonly showUser: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const record = await authServices.accounts.directory(ports).findByIdOrThrow(Number(user.id));

		return privateJsonResponse(
			this.accountProfile({ record, user, established: ports.established }),
		);
	};

	readonly register: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		if (
			!authServices.config.registrationEnabled ||
			authServices.config.enterpriseSsoRequired(ports.established.tenant.id)
		) {
			return privateJsonResponse({ error: 'Not found' }, { status: 404 });
		}

		const { name, email, password } = await parseJsonBody(request, parseRegisterCredentials);

		// The response is the same whether or not the email was taken.
		await authServices.workflows.register(
			ports,
			{ name, email, password },
			this.verificationOptions(),
		);

		return privateJsonResponse({ ok: true }, { status: 201 });
	};

	readonly loginWithCookie: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const credentials = await parseJsonBody(request, parseLoginCredentials);

		const outcome = await authServices.workflows.signIn(ports, request, credentials);

		if (outcome.status === 'refused') {
			return outcome.response;
		}

		if (outcome.status === 'denied') {
			return loginDenied(outcome.error);
		}

		const payload = privateJsonResponse({ ok: true });

		payload.headers.append('set-cookie', outcome.setCookie);

		return authServices.workflows.rotateBrowserCsrf(payload);
	};

	readonly loginWithToken: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const credentials = await parseJsonBody(request, parseTokenCredentials);

		const outcome = await authServices.workflows.issueToken(ports, request, credentials);

		if (outcome.status === 'refused') {
			return outcome.response;
		}

		if (outcome.status === 'denied') {
			return loginDenied(outcome.error);
		}

		if (outcome.status === 'membership-required') {
			return privateJsonResponse(
				{ error: 'Active workspace membership required.' },
				{ status: 403 },
			);
		}

		return privateJsonResponse(issuedApiToken(outcome));
	};

	readonly logoutCookie: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const payload = privateJsonResponse({ ok: true });

		payload.headers.append('set-cookie', await authServices.workflows.signOut(ports, request));

		return authServices.workflows.rotateBrowserCsrf(payload);
	};

	readonly logoutBearer: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const { user, credentialSource } = await ports.auth.resolveWithSource(request);

		if (credentialSource === 'bearer') {
			await authServices.workflows.revokeBearerToken(ports, user);
		}

		const payload = privateJsonResponse({ ok: true });

		if (authServices.csrf && credentialSource === 'session') {
			payload.headers.append('set-cookie', await authServices.workflows.signOut(ports, request));
			authServices.workflows.rotateBrowserCsrf(payload);
		}

		return payload;
	};

	readonly csrf: BusinessRouteHandler = async (request) => {
		const { authServices } = this;

		if (!authServices.csrf) {
			return privateJsonResponse({ error: 'Not found' }, { status: 404 });
		}

		return privateJsonResponse(
			csrfResponse(resolveCsrfTokenForRequest(request, authServices.csrf)),
		);
	};

	readonly forgotPassword: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const email = await parseJsonBody(request, parseForgotPasswordEmail);

		const outcome = await authServices.workflows.requestPasswordReset(ports, request, email, {
			link: this.options.browserLinks ? '/reset-password' : '/api/v1/auth/reset-password',
		});

		return outcome.status === 'refused' ? outcome.response : privateJsonResponse({ ok: true });
	};

	readonly resetPassword: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const body = await parseJsonBody(request, (payload) => payload);

		const password =
			typeof body === 'object' && body !== null && 'password' in body ? body.password : undefined;

		const outcome = await authServices.workflows.resetPassword(ports, request, {
			email: new URL(request.url).searchParams.get('email'),
			password,
		});

		if (outcome.status === 'refused') {
			return outcome.response;
		}

		if (outcome.status === 'invalid') {
			return privateJsonResponse({ error: 'Invalid or expired reset link.' }, { status: 403 });
		}

		if (outcome.status === 'invalid-password') {
			return privateJsonResponse(
				{ error: 'Use a password between 8 and 1024 characters.' },
				{ status: 422 },
			);
		}

		return privateJsonResponse({ ok: true });
	};

	readonly verifyEmail: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const outcome = await authServices.workflows.verifyEmail(ports, request);

		if (outcome.status === 'invalid') {
			return privateJsonResponse(
				{ error: 'Invalid or expired verification link.' },
				{ status: 403 },
			);
		}

		return privateJsonResponse({ ok: true });
	};

	readonly sendVerification: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const outcome = await authServices.workflows.sendVerification(ports, request, user, {
			link: this.verificationLink,
		});

		return outcome.status === 'refused' ? outcome.response : privateJsonResponse({ ok: true });
	};

	readonly changeEmail: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const fields = await parseJsonBody(request, (payload) =>
			validateObject(payload, {
				current_password: [required(), stringRule()],
				email: [required(), stringRule()],
			}),
		);

		const outcome = await authServices.workflows.changeEmail(ports, request, user, {
			currentPassword: String(fields.current_password),
			newEmail: String(fields.email),
			...this.verificationOptions(),
		});

		if (outcome.status === 'refused') {
			return outcome.response;
		}

		if (outcome.status === 'unconfirmed') {
			return privateJsonResponse({ error: 'Could not confirm your password.' }, { status: 403 });
		}

		if (outcome.status === 'duplicate') {
			return privateJsonResponse({ error: 'The address is already in use.' }, { status: 409 });
		}

		return privateJsonResponse({ ok: true });
	};

	readonly changePassword: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const fields = await parseJsonBody(request, (payload) =>
			validateObject(payload, {
				current_password: [required(), stringRule()],
				password: [required(), stringRule()],
			}),
		);

		const outcome = await authServices.workflows.changePassword(ports, request, user, {
			currentPassword: String(fields.current_password),
			newPassword: String(fields.password),
		});

		if (outcome.status === 'refused') {
			return outcome.response;
		}

		if (outcome.status === 'unconfirmed') {
			return privateJsonResponse({ error: 'Could not confirm your password.' }, { status: 403 });
		}

		return privateJsonResponse({ ok: true });
	};

	readonly manageCredentials: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const { user, credentialSource } = await ports.auth.resolveWithSource(request);

		const cookie = Boolean(authServices.csrf);

		const supported = cookie
			? credentialSource === 'session'
			: credentialSource === 'bearer' && user?.tokenId !== undefined;

		if (!user || !supported) {
			return privateJsonResponse({ error: 'Unsupported credential.' }, { status: 403 });
		}

		const command = await parseJsonBody(request, (payload) =>
			parseCredentialManagement(payload, cookie),
		);

		const outcome = await authServices.workflows.manageCredentials(ports, request, user, command);

		if (outcome.status === 'refused') {
			return outcome.response;
		}

		if (outcome.status === 'unconfirmed') {
			return privateJsonResponse({ error: 'Confirm your password.' }, { status: 403 });
		}

		return privateJsonResponse({ devices: outcome.devices, tokens: outcome.tokens });
	};

	readonly confirmPassword: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const { password } = await parseJsonBody(request, (payload) =>
			validateObject(payload, { password: [required(), stringRule()] }),
		);

		const outcome = await authServices.workflows.confirmPassword(
			ports,
			request,
			user,
			String(password),
		);

		switch (outcome.status) {
			case 'refused':
				return outcome.response;
			case 'changed':
				throw new ConflictError('Account changed. Sign in again.');
			case 'incorrect':
				return privateJsonResponse({ error: 'That password is not correct.' }, { status: 422 });
		}

		const response = privateJsonResponse({ ok: true });

		response.headers.append('set-cookie', outcome.setCookie);

		return response;
	};

	readonly showMfaSetup: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		return privateJsonResponse(await authServices.workflows.beginMfaEnrollment(ports, user));
	};

	readonly enrollMfa: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const fields = await parseJsonBody(request, (payload) =>
			validateObject(payload, {
				secret: [required(), stringRule()],
				proof: [required(), stringRule()],
				code: [required(), stringRule()],
				...this.mfaPasswordRules(),
			}),
		);

		const outcome = await authServices.workflows.enrollMfa(ports, request, user, {
			secret: String(fields.secret),
			proof: String(fields.proof),
			code: String(fields.code),
			...this.mfaPassword(fields),
		});

		switch (outcome.status) {
			case 'refused':
				return outcome.response;
			case 'unconfirmed':
				return privateJsonResponse({ error: 'Confirm your password.' }, { status: 403 });
			case 'already-enrolled':
				return privateJsonResponse(
					{ error: 'An authenticator is already enrolled.' },
					{ status: 409 },
				);
			case 'invalid-code':
				return privateJsonResponse(
					{ error: 'Could not confirm that code or setup proposal.' },
					{ status: 422 },
				);
			case 'enrolled': {
				const response = privateJsonResponse({
					recoveryCodes: outcome.recoveryCodes,
					...(outcome.token
						? { token: outcome.token, expires_at: outcome.expiresAt?.toISOString() }
						: {}),
				});

				if (outcome.setCookie) {
					response.headers.append('set-cookie', outcome.setCookie);
					authServices.workflows.rotateBrowserCsrf(response);
				}

				return response;
			}
		}
	};

	readonly manageMfa: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const fields = await parseJsonBody(request, (payload) =>
			validateObject(payload, {
				action: [required(), stringRule()],
				code: [required(), stringRule()],
				...this.mfaPasswordRules(),
			}),
		);

		if (fields.action !== 'regenerate' && fields.action !== 'disable') {
			return privateJsonResponse({ error: 'Invalid MFA action.' }, { status: 422 });
		}

		const result = await authServices.workflows.manageMfa(ports, request, user, {
			action: fields.action,
			code: String(fields.code),
			...this.mfaPassword(fields),
		});

		switch (result.status) {
			case 'refused':
				return result.response;
			case 'unconfirmed':
				return privateJsonResponse({ error: 'Confirmation required.' }, { status: 423 });
			case 'invalid-code':
				return privateJsonResponse({ error: 'Could not confirm that code.' }, { status: 422 });
			case 'required':
				return privateJsonResponse({ error: 'Administrator MFA is required.' }, { status: 403 });
			case 'changed':
				return privateJsonResponse({ recoveryCodes: result.recoveryCodes });
		}
	};

	readonly changeWorkspaceMember: BusinessRouteHandler = async (request, ports) => {
		const user = await ports.auth.requireUser(request);

		const change = await parseJsonBody(request, parseWorkspaceChange);

		const changed = await changeWorkspaceMember(ports.database, user, change);

		return changed
			? privateJsonResponse({ ok: true })
			: privateJsonResponse(
					{ error: 'No applicable workspace membership change.' },
					{ status: 404 },
				);
	};

	readonly acceptWorkspaceInvitation: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const accepted = await authServices.workflows.acceptWorkspaceInvitation(ports, user);

		return accepted
			? privateJsonResponse({ ok: true })
			: privateJsonResponse({ error: 'No pending workspace invitation.' }, { status: 404 });
	};
}
