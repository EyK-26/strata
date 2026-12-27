import type { AuthUser } from '#core/auth/authContext';
import type { AuthAccountLookup, AuthUserRecord } from '#core/contracts/authUserDirectory';
import { ConflictError } from '#core/errors/http';
import { API_PREFIX } from '#core/http/apiPrefix';
import { type CsrfTokenOptions, resolveCsrfTokenForRequest } from '#core/http/csrfToken';
import { FormRequest, type FormRequestClass } from '#core/http/formRequest';
import { defineJsonResource } from '#core/http/resources';
import { privateJsonResponse, refusalResponse } from '#core/http/response';
import { parseJsonBody } from '#core/http/validation';
import type { FrameworkText } from '#core/language/translate';
import { rule } from '#core/validation/rules';

import { parseWorkspaceChange, workspaceChangeSchema } from '../membershipService';
import type { BusinessRouteHandler, EstablishedRequest } from '../persistenceContracts';

import type { AccountPersistence } from './accountDirectory';
import type { AccountFlows, PasswordLoginDenial } from './accountFlows';
import { passwordProofRule } from './accountPassword';
import {
	accountRequestContracts,
	parseAccountName,
	parseChangeEmail,
	parseChangePassword,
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

export const accountOkResponse = defineJsonResource<true>()({
	ok: { schema: { const: true }, read: (ok) => ok },
});

const passwordProof = [passwordProofRule] as const;

const requiredText = [rule.required(), rule.string()] as const;

const ConfirmPasswordRequest = FormRequest.rules({ password: passwordProof });

const enrollFields = { setupToken: requiredText, code: requiredText };

const mfaActions = ['regenerate', 'disable'] as const;

const manageFields = { action: requiredText, code: requiredText };

const MfaEnrollmentRequest = FormRequest.rules(enrollFields);

const CookieMfaManagementRequest = FormRequest.rules(manageFields);

const BearerMfaManagementRequest = FormRequest.rules({ ...manageFields, password: passwordProof });

export const issuedApiToken = defineJsonResource<{ token: string; expiresAt: Date }>()({
	token: { schema: { type: 'string' }, read: (outcome) => outcome.token },
	expires_at: {
		schema: { type: 'string', format: 'date-time' },
		read: (outcome) => outcome.expiresAt.toISOString(),
	},
});

const LOGIN_DENIALS = {
	invalid_credentials: [422, 'These credentials do not match our records.'],
	account_inactive: [422, 'This account is not active.'],
	mfa_required: [401, 'A code from your authenticator is required.'],
	mfa_invalid: [422, 'That authentication code is not valid.'],
} as const satisfies Record<PasswordLoginDenial['error'], readonly [number, FrameworkText]>;

function loginDenied(error: PasswordLoginDenial['error']): Response {
	const [status, message] = LOGIN_DENIALS[error];

	return refusalResponse(status, message, error);
}

interface AccountApiControllerOptions {
	/** Issue signed links to the browser account pages when those pages are mounted. */
	readonly browserLinks?: boolean;
	/** With workspaces, the current account resource names the selected one. */
	readonly rls?: boolean;
	/** Send verification links on registration and changes of email. */
	readonly emailVerification?: boolean;
}

interface AccountApiServices {
	readonly config: Pick<AccountRuntime, 'registrationEnabled' | 'enterpriseSsoRequired'>;
	readonly workflows: AccountFlows;
	readonly accounts: {
		directory(ports: AccountPersistence): AuthAccountLookup;
		emailIdentifier(email: string): string;
	};
	readonly csrf?: CsrfTokenOptions;
}

type AccountActionRequest =
	| 'changeName'
	| 'changeEmail'
	| 'changePassword'
	| 'confirmPassword'
	| 'credentials'
	| 'enrollMfa'
	| 'manageMfa'
	| 'changeWorkspaceMember';

/** JSON handlers for account workflows. Mount these using the account route policies. */
export class AccountApiController {
	readonly accountProfile;
	readonly requestContracts: Readonly<
		Record<AccountActionRequest, Pick<FormRequestClass, 'schema'>>
	>;
	private readonly requests;
	private readonly verificationLink: string;

	constructor(
		protected readonly authServices: AccountApiServices,
		private readonly options: AccountApiControllerOptions = {},
	) {
		this.accountProfile = accountProfileResource(Boolean(options.rls));
		this.verificationLink = options.browserLinks
			? '/email/verify'
			: `${API_PREFIX}/auth/verify-email`;
		const cookie = Boolean(authServices.csrf);

		this.requests = Object.freeze({
			changeName: accountRequestContracts.changeName,
			changeEmail: accountRequestContracts.changeEmail,
			changePassword: accountRequestContracts.changePassword,
			confirmPassword: ConfirmPasswordRequest,
			credentials: cookie
				? accountRequestContracts.credentialsCookie
				: accountRequestContracts.credentialsBearer,
			enrollMfa: MfaEnrollmentRequest,
			manageMfa: cookie ? CookieMfaManagementRequest : BearerMfaManagementRequest,
			changeWorkspaceMember: { schema: workspaceChangeSchema },
		});
		this.requestContracts = Object.freeze({
			...this.requests,
			manageMfa: {
				schema: {
					allOf: [
						this.requests.manageMfa.schema ?? {},
						{ properties: { action: { enum: [...mfaActions] } } },
					],
				},
			},
		});
	}

	private verificationOptions() {
		return this.options.emailVerification ? { verificationLink: this.verificationLink } : undefined;
	}

	readonly showUser: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const record = await authServices.accounts.directory(ports).findByIdOrThrow(user.id);

		return privateJsonResponse(
			this.accountProfile({ record, user, established: ports.established }),
		);
	};

	readonly register: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const sign = await authServices.workflows.registration(ports, request);

		if (!sign || sign === 'closed') {
			return refusalResponse(404, 'Not Found');
		}

		const { invitation } = sign;

		// An invitation decides the address: whatever the body says of it is ignored.
		const { name, email, password } = await parseJsonBody(request, (body) =>
			parseRegisterCredentials(invitation ? { ...Object(body), email: invitation.email } : body),
		);

		if (invitation) {
			const { status } = await authServices.workflows.registerInvited(ports, invitation, {
				name,
				password,
			});

			if (status === 'duplicate') {
				return refusalResponse(
					409,
					'An account with this address exists: sign in, or reset its password.',
					'account_exists',
				);
			}
		} else {
			// The response is the same whether or not the email was taken.
			await authServices.workflows.register(
				ports,
				request,
				{ name, email, password },
				this.verificationOptions(),
			);
		}

		return privateJsonResponse(accountOkResponse(true), { status: 201 });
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

		const payload = privateJsonResponse(accountOkResponse(true));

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
			return refusalResponse(
				403,
				'Active workspace membership required.',
				'workspace_membership_required',
			);
		}

		return privateJsonResponse(issuedApiToken(outcome));
	};

	readonly logoutCookie: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const payload = privateJsonResponse(accountOkResponse(true));

		payload.headers.append('set-cookie', await authServices.workflows.signOut(ports, request));

		return authServices.workflows.rotateBrowserCsrf(payload);
	};

	readonly logoutBearer: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const { user, credentialSource } = await ports.auth.resolveWithSource(request);

		if (credentialSource === 'bearer') {
			await authServices.workflows.revokeBearerToken(ports, user);
		}

		const payload = privateJsonResponse(accountOkResponse(true));

		if (authServices.csrf && credentialSource === 'session') {
			payload.headers.append('set-cookie', await authServices.workflows.signOut(ports, request));
			authServices.workflows.rotateBrowserCsrf(payload);
		}

		return payload;
	};

	readonly csrf: BusinessRouteHandler = async (request) => {
		const { authServices } = this;

		if (!authServices.csrf) {
			return refusalResponse(404, 'Not Found');
		}

		return privateJsonResponse(
			csrfResponse(resolveCsrfTokenForRequest(request, authServices.csrf)),
		);
	};

	readonly forgotPassword: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const email = await parseJsonBody(request, parseForgotPasswordEmail);

		const outcome = await authServices.workflows.requestPasswordReset(ports, request, email, {
			link: this.options.browserLinks ? '/reset-password' : `${API_PREFIX}/auth/reset-password`,
		});

		return outcome.status === 'refused'
			? outcome.response
			: privateJsonResponse(accountOkResponse(true));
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
			return refusalResponse(403, 'Invalid or expired reset link.', 'invalid_link');
		}

		if (outcome.status === 'invalid-password') {
			return refusalResponse(422, outcome.message);
		}

		return privateJsonResponse(accountOkResponse(true));
	};

	readonly verifyEmail: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const outcome = await authServices.workflows.verifyEmail(ports, request);

		if (outcome.status === 'invalid') {
			return refusalResponse(
				403,
				'Invalid or expired verification link. If it was for a new address, change the address again.',
				'invalid_link',
			);
		}

		if (outcome.status === 'other-account') {
			return refusalResponse(403, 'This link is for another account.', 'other_account');
		}

		return privateJsonResponse(accountOkResponse(true));
	};

	readonly sendVerification: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const outcome = await authServices.workflows.sendVerification(ports, request, user, {
			link: this.verificationLink,
		});

		return outcome.status === 'refused'
			? outcome.response
			: privateJsonResponse(accountOkResponse(true));
	};

	readonly changeName: BusinessRouteHandler = async (request, ports) => {
		const user = await ports.auth.requireUser(request);

		const input = await parseJsonBody(request, parseAccountName);

		await this.authServices.workflows.changeName(ports, user, input);

		return privateJsonResponse(accountOkResponse(true));
	};

	readonly changeEmail: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const fields = await parseJsonBody(request, parseChangeEmail);

		const outcome = await authServices.workflows.changeEmail(ports, request, user, {
			currentPassword: fields.current_password,
			newEmail: fields.email,
			...this.verificationOptions(),
		});

		if (outcome.status === 'refused') {
			return outcome.response;
		}

		if (outcome.status === 'unconfirmed') {
			return refusalResponse(403, 'That password is not correct.', 'invalid_credentials');
		}

		if (outcome.status === 'duplicate') {
			return refusalResponse(409, 'The address is already in use.');
		}

		return privateJsonResponse(accountOkResponse(true));
	};

	readonly changePassword: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const fields = await parseJsonBody(request, parseChangePassword);

		const outcome = await authServices.workflows.changePassword(ports, request, user, {
			currentPassword: fields.current_password,
			newPassword: fields.password,
		});

		if (outcome.status === 'refused') {
			return outcome.response;
		}

		if (outcome.status === 'unconfirmed') {
			return refusalResponse(403, 'That password is not correct.', 'invalid_credentials');
		}

		return privateJsonResponse(accountOkResponse(true));
	};

	readonly manageCredentials: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const { user, credentialSource } = await ports.auth.resolveWithSource(request);

		const cookie = Boolean(authServices.csrf);

		const supported = cookie
			? credentialSource === 'session'
			: credentialSource === 'bearer' && user?.tokenId !== undefined;

		if (!user || !supported) {
			return refusalResponse(403, 'Unsupported credential.');
		}

		const command = await parseJsonBody(request, (payload) =>
			parseCredentialManagement(payload, cookie),
		);

		const outcome = await authServices.workflows.manageCredentials(ports, request, user, command);

		if (outcome.status === 'refused') {
			return outcome.response;
		}

		if (outcome.status === 'unconfirmed') {
			return refusalResponse(403, 'Confirm your password.', 'password_confirmation_required');
		}

		return privateJsonResponse({ devices: outcome.devices, tokens: outcome.tokens });
	};

	readonly confirmPassword: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const { password } = await new this.requests.confirmPassword().validate(request);

		const outcome = await authServices.workflows.confirmPassword(ports, request, user, password);

		switch (outcome.status) {
			case 'refused':
				return outcome.response;
			case 'changed':
				throw new ConflictError('Account changed. Sign in again.');
			case 'incorrect':
				return refusalResponse(422, 'That password is not correct.', 'invalid_credentials');
		}

		if (outcome.status === 'issued') {
			return privateJsonResponse({
				confirmation: outcome.confirmation,
				expiresAt: outcome.expiresAt.toISOString(),
			});
		}

		const response = privateJsonResponse(accountOkResponse(true));

		response.headers.append('set-cookie', outcome.setCookie);

		return response;
	};

	readonly showMfaSetup: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const { setCookie, ...proposal } = await authServices.workflows.beginMfaEnrollment(
			ports,
			user,
			request,
		);

		const response = privateJsonResponse(proposal);

		if (setCookie) {
			response.headers.append('set-cookie', setCookie);
		}

		return response;
	};

	readonly enrollMfa: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const fields = await new this.requests.enrollMfa().validate(request);

		const outcome = await authServices.workflows.enrollMfa(ports, request, user, fields);

		switch (outcome.status) {
			case 'refused':
				return outcome.response;
			case 'unconfirmed':
				return refusalResponse(403, 'Confirm your password.', 'password_confirmation_required');
			case 'already-enrolled':
				return refusalResponse(409, 'An authenticator is already enrolled.');
			case 'invalid-setup':
			case 'invalid-code':
				return refusalResponse(
					422,
					'Could not confirm that code or setup proposal.',
					'mfa_invalid',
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

		const fields = await new this.requests.manageMfa().validate(request);

		const action = mfaActions.find((allowed) => allowed === fields.action);

		if (!action) {
			return refusalResponse(422, 'Invalid MFA action.');
		}

		const result = await authServices.workflows.manageMfa(ports, request, user, {
			...fields,
			action,
		});

		switch (result.status) {
			case 'refused':
				return result.response;
			case 'unconfirmed':
				return refusalResponse(423, 'Password confirmation required.');
			case 'invalid-code':
				return refusalResponse(422, 'That authentication code is not valid.', 'mfa_invalid');
			case 'required':
				return refusalResponse(403, 'Administrator MFA is required.', 'mfa_enrollment_required');
			case 'changed':
				return privateJsonResponse({ recoveryCodes: result.recoveryCodes });
		}
	};

	readonly changeWorkspaceMember: BusinessRouteHandler = async (request, ports) => {
		const user = await ports.auth.requireUser(request);

		const command = await parseJsonBody(request, parseWorkspaceChange);

		const changed = await this.authServices.workflows.changeWorkspaceMembership(
			ports,
			user,
			command,
			{ linkToPage: this.options.browserLinks },
		);

		// Every invitation answers alike, so it reveals nothing about which emails have accounts.
		if (command.action === 'invite') {
			return privateJsonResponse(accountOkResponse(true), { status: 202 });
		}

		return changed
			? privateJsonResponse(accountOkResponse(true))
			: refusalResponse(404, 'No applicable membership change.');
	};

	readonly listWorkspaceInvitations: BusinessRouteHandler = async (request, ports) => {
		const user = await ports.auth.requireUser(request);

		return privateJsonResponse({
			invitations: await this.authServices.workflows.workspaceInvitations(ports, user),
		});
	};

	readonly acceptWorkspaceInvitation: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const user = await ports.auth.requireUser(request);

		const accepted = await authServices.workflows.acceptWorkspaceInvitation(ports, request, user);

		return accepted
			? privateJsonResponse(accountOkResponse(true))
			: refusalResponse(404, 'No pending workspace invitation.');
	};
}
