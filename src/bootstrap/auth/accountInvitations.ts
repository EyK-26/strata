import type { AuthUser } from '#core/auth/authContext';
import { hashPassword } from '#core/auth/password';
import { isUniqueConstraintError } from '#core/database/errors';
import { ConflictError, NotFoundError } from '#core/errors/http';
import { API_PREFIX } from '#core/http/apiPrefix';
import { absoluteTemporarySignedUrl, hasValidSignature } from '#core/http/signedUrl';
import { frameworkText } from '#core/language/language';
import { appLogger } from '#core/logging/logger';
import { transportErrorCodes } from '#core/mail/mailer';

import {
	acceptWorkspaceInvite,
	changeWorkspaceMember,
	delayInvitationMail,
	listWorkspaceInvitations,
	listWorkspaceMembers,
	WORKSPACE_INVITATION_DAYS,
	type WorkspaceCommand,
	workspaceInvitationStanding,
} from '../membershipService';

import {
	authTimestamp,
	type createAccountAccess,
	deferAuthEffect,
	establishedTenantId,
	runAuthTransaction,
} from './accountAccess';
import { deliverAccountMail, logWithoutFailing } from './accountDelivery';
import { type AccountDirectoryDefinition, readStored } from './accountDirectory';
import type {
	AccountFlowContext,
	AccountPrincipal,
	AccountQueries,
	AccountRequestPorts,
	AccountSettings,
} from './accountFlows';
import { assertNewPassword } from './accountPassword';
import { registerAccount } from './accountWorkflows';
import type { createBrowserSessions } from './browserSessions';

/** The page an invitation link names. Its signature also serves the sign-up and JSON routes. */
const INVITATION_PAGE = '/invitation';

/** An invitation that the link of a request still opens. */
export interface LinkedInvitation {
	readonly email: string;
	/** An account with the invited address exists. */
	readonly registered: boolean;
}

/** Whether a request's link proves this address. One that opens nothing is as good as none. */
const proves = (invitation: LinkedInvitation | 'closed' | undefined, email?: string | null) =>
	typeof invitation === 'object' && invitation.email === email;

export function createAccountInvitations(
	context: Pick<AccountFlowContext, 'mail' | 'runInTenant' | 'workspace' | 'workspaceOrigin'> &
		AccountQueries<
			| 'directory'
			| 'emailColumns'
			| 'storedEmailColumns'
			| 'emailIdentifier'
			| 'revealEmail'
			| 'revealName'
		> &
		AccountSettings<'enterpriseSsoRequired' | 'registrationEnabled' | 'signatureSecret'>,
	{ user: User }: Pick<AccountDirectoryDefinition['models'], 'user'>,
	{ tenantColumn }: Pick<AccountDirectoryDefinition['schema'], 'tenantColumn'>,
	identity: Pick<
		ReturnType<typeof createAccountAccess>,
		'openInvitation' | 'recordSuccess' | 'runAuthWrite' | 'withAccount'
	>,
	sessions: Pick<ReturnType<typeof createBrowserSessions>, 'signInBrowserSession'>,
) {
	const { accounts, config } = context;

	const invitedAddress = (stored: string) => readStored(accounts.revealEmail, stored);

	/**
	 * The invitation a request's signed link opens: undefined without a link, `'closed'` when the
	 * signature is refused or nothing is open for it.
	 */
	async function linkedInvitation(
		ports: AccountRequestPorts,
		request: Request,
	): Promise<LinkedInvitation | 'closed' | undefined> {
		const url = new URL(request.url);

		const id = url.searchParams.get('invitation');

		if (id === null || !context.workspace) {
			return undefined;
		}

		url.pathname = INVITATION_PAGE;

		const workspace = establishedTenantId(ports);

		if (!hasValidSignature(url, config.signatureSecret, { workspace })) {
			return 'closed';
		}

		const stored = await identity.openInvitation(ports, id);

		const email = stored === undefined ? null : invitedAddress(stored);

		if (email === null) {
			return 'closed';
		}

		const registered = Boolean(await accounts.directory(ports).findByEmail(email));

		return { email, registered };
	}

	return {
		linkedInvitation,

		/**
		 * The sign-up a request may use: that of the invitation its link opens, or else open
		 * registration. `'closed'` for a link that opens nothing; null where neither serves it.
		 */
		async registration(
			ports: AccountRequestPorts,
			request: Request,
		): Promise<{ readonly invitation?: LinkedInvitation } | 'closed' | null> {
			const invitation = await linkedInvitation(ports, request);

			if (invitation === 'closed') {
				return invitation;
			}

			const served =
				!config.enterpriseSsoRequired(ports.established.tenant.id) &&
				(invitation !== undefined || config.registrationEnabled);

			return served ? { invitation } : null;
		},

		/** Creates the invited account, verified and a member, or nothing at all. */
		async registerInvited(
			ports: AccountRequestPorts,
			{ email }: LinkedInvitation,
			input: { readonly name: string; readonly password: string },
		): Promise<
			{ readonly status: 'duplicate' } | { readonly status: 'joined'; readonly id: number }
		> {
			assertNewPassword(input.password);

			const password = await hashPassword(input.password);

			const tenantId = establishedTenantId(ports);

			const id = await registerAccount(ports, email, {
				write: (selected, address, work) =>
					identity.runAuthWrite(selected, accounts.emailIdentifier(address), work),
				transaction: runAuthTransaction,
				create: async (child) => {
					const created = await child.database.model(User).create(
						{},
						{
							name: input.name,
							password,
							...accounts.emailColumns(email),
							email_verified_at: authTimestamp(child),
							is_admin: false,
							...(tenantColumn ? { tenant_id: tenantId } : {}),
						},
					);

					const userId = Number(created.get('id'));

					const joined = await identity.runAuthWrite(child, userId, ({ database }) =>
						acceptWorkspaceInvite(
							database,
							{ id: userId, isActive: true, authVersion: 0, emailVerifiedAt: new Date() },
							tenantId,
						),
					);

					// Revoked since the link was read: the account is rolled back with it.
					if (!joined) {
						throw new NotFoundError();
					}

					return userId;
				},
				isUniqueViolation: isUniqueConstraintError,
				accountExists: async (selected, address) =>
					Boolean(await accounts.directory(selected).findByEmail(address)),
			});

			if (id !== undefined) {
				identity.recordSuccess(ports, 'email-verification', 'signed-link');
			}

			return id === undefined ? { status: 'duplicate' } : { status: 'joined', id };
		},

		/** Signs the browser in to the account a sign-up has just created. */
		signInRegistered(ports: AccountRequestPorts, request: Request, id: number): Promise<Response> {
			return identity.withAccount(ports, id, async (record, child) => {
				if (!record) {
					throw new ConflictError('Account changed. Sign in again.');
				}

				identity.recordSuccess(child, 'login', 'password');

				return sessions.signInBrowserSession(request, child, record);
			});
		},

		/**
		 * A membership change by a workspace administrator. An invitation is answered alike
		 * whether or not the address has an account, and is mailed either way once the change
		 * commits; a failed delivery is logged and the invitation stands. Inviting again sends once
		 * the address's mail window has passed: five minutes after a refused delivery, an hour
		 * after an accepted one.
		 */
		async changeWorkspaceMembership(
			ports: AccountRequestPorts,
			actor: AuthUser,
			command: WorkspaceCommand,
			options: {
				/** Mail the link to the page that accepts it, not to the JSON routes. */
				readonly linkToPage?: boolean;
			} = {},
		) {
			if (command.action !== 'invite') {
				return changeWorkspaceMember(
					ports.database,
					actor,
					command.action === 'revoke' && 'email' in command
						? { action: command.action, emailLookup: accounts.emailIdentifier(command.email) }
						: command,
				);
			}

			const address = command.email.trim().toLowerCase();

			const emailLookup = accounts.emailIdentifier(address);

			const invitationId = await changeWorkspaceMember(ports.database, actor, {
				action: command.action,
				role: command.role,
				emailLookup,
				storedEmail: accounts.storedEmailColumns(address).email,
			});

			if (invitationId) {
				const origin = await context.workspaceOrigin(
					ports.established.tenant,
					ports.established.workspaceHostname,
				);

				const subject = frameworkText('You have been invited to a workspace');

				const tenantId = ports.established.tenant.id;

				// Only the mail holds the signature, so following the link proves the address.
				const link = new URL(
					absoluteTemporarySignedUrl(
						INVITATION_PAGE,
						WORKSPACE_INVITATION_DAYS * 86_400,
						{ invitation: String(invitationId) },
						origin.href,
						config.signatureSecret,
						{ workspace: tenantId },
					),
				);

				const route = (path: string) => `POST ${new URL(`${path}${link.search}`, link)}`;

				const join = route(`${API_PREFIX}/auth/workspace-invitation`);

				const register = route(`${API_PREFIX}/auth/register`);

				const days = WORKSPACE_INVITATION_DAYS;

				const how = options.linkToPage
					? `${frameworkText('Open this page within :days days to accept the invitation.', { days })}\n\n${link}`
					: config.enterpriseSsoRequired(tenantId)
						? frameworkText('Sign in and accept the invitation within :days days: :join', {
								days,
								join,
							})
						: `${frameworkText('Within :days days, create an account: :register', { days, register })}\n${frameworkText('With an account, sign in and accept: :join', { join })}`;

				const workspace = frameworkText('You can join the workspace ":workspace".', {
					workspace: ports.established.tenant.slug,
				});

				const body = `${subject}\n\n${workspace} ${how}\n`;

				await deferAuthEffect(ports, async () => {
					const delivered = await deliverAccountMail(
						context.mail,
						{ to: address, subject, body },
						'Workspace invitation',
					);

					if (delivered) {
						return;
					}

					try {
						await context.runInTenant(tenantId, (database) =>
							delayInvitationMail(database, emailLookup),
						);
					} catch (error) {
						// The window passes on its own; the invitation is already recorded.
						logWithoutFailing(() =>
							appLogger.error('Workspace invitation mail window not shortened', {
								codes: transportErrorCodes(error),
							}),
						);
					}
				});
			}

			return true;
		},

		/** The members of the request's workspace. The route decides who may ask. */
		workspaceMembers(ports: AccountRequestPorts) {
			return listWorkspaceMembers(ports.database, accounts);
		},

		/**
		 * The workspace's pending invitations, with the invited addresses. One that cannot be read
		 * is listed without an address and stays: the right keys read it again.
		 */
		async workspaceInvitations(ports: AccountRequestPorts, actor: AuthUser) {
			const invitations = await listWorkspaceInvitations(ports.database, actor);

			const listed = invitations.map(({ id, storedEmail, role, invitedAt, expiresAt }) => ({
				id,
				email: invitedAddress(storedEmail),
				role,
				invitedAt: new Date(invitedAt).toISOString(),
				expiresAt: new Date(expiresAt).toISOString(),
			}));

			const unreadable = listed.filter(({ email }) => email === null).length;

			if (unreadable) {
				logWithoutFailing(() =>
					appLogger.warn('Unreadable workspace invitations', {
						tenantId: ports.established.tenant.id,
						count: unreadable,
					}),
				);
			}

			return listed;
		},

		/** What the invitation page shows a signed-in account. */
		async workspaceInvitationState(
			ports: AccountRequestPorts,
			user: AccountPrincipal,
			invitation?: LinkedInvitation | 'closed',
		) {
			return identity.withAccount(ports, user.id, async (record, child) => {
				if (!record || record.auth_version !== user.authVersion) {
					throw new ConflictError('Account changed. Sign in again.');
				}

				const standing = await workspaceInvitationStanding(
					child.database,
					record.id,
					establishedTenantId(child),
				);

				// Nothing is said about invitations to an address nobody has proven.
				return standing === 'member' || record.email_verified_at || proves(invitation, record.email)
					? standing
					: ('unverified' as const);
			});
		},

		/**
		 * A verified account can accept its invitation on the workspace's selected host. The
		 * invitation link of its own address verifies it.
		 */
		async acceptWorkspaceInvitation(
			ports: AccountRequestPorts,
			request: Request,
			user: AccountPrincipal,
		) {
			if (!context.workspace) {
				throw new TypeError('Membership invitations require a workspace application.');
			}

			const invitation = await linkedInvitation(ports, request);

			return identity.withAccount(ports, user.id, async (record, child) => {
				if (!record || record.auth_version !== user.authVersion) {
					throw new ConflictError('Account changed. Sign in again.');
				}

				let emailVerifiedAt = record.email_verified_at;

				if (!emailVerifiedAt && proves(invitation, record.email)) {
					emailVerifiedAt = new Date();

					const account = await child.database.model(User).findOrFail(record.id);

					await account.set('email_verified_at', authTimestamp(child, emailVerifiedAt)).save();
					identity.recordSuccess(child, 'email-verification', 'signed-link');
				}

				return acceptWorkspaceInvite(
					child.database,
					{
						id: record.id,
						isActive: record.is_active,
						authVersion: record.auth_version,
						emailVerifiedAt,
					},
					establishedTenantId(child),
				);
			});
		},
	};
}
