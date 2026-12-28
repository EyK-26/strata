import type { AuthUser } from '#core/auth/authContext';
import { hashPassword } from '#core/auth/password';
import { BadRequestError, NotFoundError } from '#core/errors/http';
import { API_PREFIX } from '#core/http/apiPrefix';
import { absoluteTemporarySignedUrl, hasValidSignature } from '#core/http/signedUrl';
import { frameworkText } from '#core/language/language';
import { appLogger } from '#core/logging/logger';
import { transportErrorCodes } from '#core/mail/mailer';

import {
	acceptWorkspaceInvite,
	accountId,
	changeWorkspaceMember,
	delayInvitationMail,
	listWorkspaceInvitations,
	listWorkspaceMembers,
	UUID,
	WORKSPACE_INVITATION_DAYS,
	type WorkspaceCommand,
	workspaceInvitationStanding,
} from '../membershipService';

import {
	accountChanged,
	addressTaken,
	type createAccountAccess,
	deferAuthEffect,
	establishedWorkspaceId,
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
import { mailedLink } from './accountLinks';
import { assertNewPassword } from './accountPassword';
import type { createBrowserSessions } from './browserSessions';

/** The page an invitation link names. Its signature also serves the sign-up and JSON routes. */
const INVITATION_PAGE = '/invitation';

/** An invitation that the link of a request still opens. */
export interface LinkedInvitation {
	readonly email: string;
	/** An account with the invited address exists. */
	readonly registered: boolean;
}

/** How many members or invitations one answer lists. */
const LISTED = 100;

/** The id a page starts after, as a query gives it: none for the first page. */
function startAfter<T>(query: string | null, read: (query: string) => T | undefined) {
	const after = query === null ? undefined : read(query);

	if (query !== null && after === undefined) {
		throw new BadRequestError('Query input is invalid.');
	}

	return after;
}

/** One page of a list that was read with one entry more, and the id the next page starts after. */
function pageOf<T extends { readonly id: number | string }>(
	entries: readonly T[],
): { readonly page: readonly T[]; readonly next: T['id'] | null } {
	const page = entries.slice(0, LISTED);

	return { page, next: entries.length > LISTED ? (page.at(-1)?.id ?? null) : null };
}

/** Whether a request's link proves this address. One that opens nothing is as good as none. */
const proves = (invitation: LinkedInvitation | 'closed' | undefined, email?: string | null) =>
	typeof invitation === 'object' && invitation.email === email;

export function createAccountInvitations(
	context: Pick<AccountFlowContext, 'mail' | 'runInWorkspace' | 'workspace' | 'workspaceOrigin'> &
		AccountQueries<
			| 'directory'
			| 'storedEmailColumns'
			| 'emailIdentifier'
			| 'newAccountColumns'
			| 'revealEmail'
			| 'revealName'
		> &
		AccountSettings<'enterpriseSsoRequired' | 'links' | 'registrationEnabled' | 'signatureSecret'>,
	{ user: User }: Pick<AccountDirectoryDefinition['models'], 'user'>,
	identity: Pick<
		ReturnType<typeof createAccountAccess>,
		'openInvitation' | 'recordSuccess' | 'runAuthWrite' | 'withAccount' | 'withPrincipal'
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

		const workspace = establishedWorkspaceId(ports);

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
				!config.enterpriseSsoRequired(ports.established.workspace.id) &&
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

			const workspaceId = establishedWorkspaceId(ports);

			let id: number;

			try {
				id = await identity.runAuthWrite(ports, accounts.emailIdentifier(email), async (child) => {
					const created = await child.database.model(User).create(
						{},
						{
							...accounts.newAccountColumns(email, input.name),
							password,
							email_verified_at: new Date().toISOString(),
						},
					);

					const userId = Number(created.get('id'));

					const joined = await identity.runAuthWrite(child, userId, ({ database }) =>
						acceptWorkspaceInvite(
							database,
							{ id: userId, isActive: true, authVersion: 0, emailVerifiedAt: new Date() },
							workspaceId,
						),
					);

					// Revoked since the link was read: the account is rolled back with it.
					if (!joined) {
						throw new NotFoundError();
					}

					return userId;
				});
			} catch (error) {
				if (!(await addressTaken(context, ports, email, error))) {
					throw error;
				}

				return { status: 'duplicate' };
			}

			identity.recordSuccess(ports, 'email-verification', 'signed-link');

			return { status: 'joined', id };
		},

		/** Signs the browser in to the account a sign-up has just created. */
		signInRegistered(ports: AccountRequestPorts, request: Request, id: number): Promise<Response> {
			return identity.withAccount(ports, id, async (record, child) => {
				if (!record) {
					throw accountChanged();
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
					ports.established.workspace,
					ports.established.workspaceHostname,
				);

				const subject = frameworkText('You have been invited to a workspace');

				const workspaceId = ports.established.workspace.id;

				// Only the mail holds the signature, so following the link proves the address.
				const link = new URL(
					absoluteTemporarySignedUrl(
						INVITATION_PAGE,
						WORKSPACE_INVITATION_DAYS * 86_400,
						{ invitation: String(invitationId) },
						origin.href,
						config.signatureSecret,
						{ workspace: workspaceId },
					),
				);

				const route = (path: string) => `POST ${new URL(`${path}${link.search}`, link)}`;

				const join = route(`${API_PREFIX}/auth/workspace-invitation`);

				const register = route(`${API_PREFIX}/auth/register`);

				const days = WORKSPACE_INVITATION_DAYS;

				const front = config.links.invitation;

				const how =
					front !== undefined || options.linkToPage
						? `${frameworkText('Open this page within :days days to accept the invitation.', { days })}\n\n${mailedLink(link.href, front, ports.established.workspace.slug)}`
						: config.enterpriseSsoRequired(workspaceId)
							? frameworkText('Sign in and accept the invitation within :days days: :join', {
									days,
									join,
								})
							: `${frameworkText('Within :days days, create an account: :register', { days, register })}\n${frameworkText('With an account, sign in and accept: :join', { join })}`;

				const workspace = frameworkText('You can join the workspace ":workspace".', {
					workspace: ports.established.workspace.slug,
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
						await context.runInWorkspace(workspaceId, (database) =>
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

		/** One page of the members of the request's workspace. The route decides who may ask. */
		async workspaceMembers(ports: AccountRequestPorts, after: string | null) {
			return pageOf(
				await listWorkspaceMembers(ports.database, accounts, {
					after: startAfter(after, accountId),
					limit: LISTED + 1,
				}),
			);
		},

		/**
		 * One page of the workspace's pending invitations, with the invited addresses. One that
		 * cannot be read is listed without an address and stays: the right keys read it again.
		 */
		async workspaceInvitations(ports: AccountRequestPorts, actor: AuthUser, after: string | null) {
			const { page, next } = pageOf(
				await listWorkspaceInvitations(ports.database, actor, {
					after: startAfter(after, (id) => (UUID.test(id) ? id : undefined)),
					limit: LISTED + 1,
				}),
			);

			const listed = page.map(({ id, storedEmail, role, invitedAt, expiresAt }) => ({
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
						workspaceId: ports.established.workspace.id,
						count: unreadable,
					}),
				);
			}

			return { page: listed, next };
		},

		/** What the invitation page shows a signed-in account. */
		async workspaceInvitationState(
			ports: AccountRequestPorts,
			user: AccountPrincipal,
			invitation?: LinkedInvitation | 'closed',
		) {
			return identity.withPrincipal(ports, user, async (record, child) => {
				const standing = await workspaceInvitationStanding(
					child.database,
					record.id,
					establishedWorkspaceId(child),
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
				throw new TypeError('Membership invitations require an application with workspaces.');
			}

			const invitation = await linkedInvitation(ports, request);

			return identity.withPrincipal(ports, user, async (record, child) => {
				let emailVerifiedAt = record.email_verified_at;

				if (!emailVerifiedAt && proves(invitation, record.email)) {
					emailVerifiedAt = new Date();

					const account = await child.database.model(User).findOrFail(record.id);

					await account.set('email_verified_at', emailVerifiedAt.toISOString()).save();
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
					establishedWorkspaceId(child),
				);
			});
		},
	};
}
