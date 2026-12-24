import type { AuthUser } from '@getstrata/core/auth/authContext';
import { AUTH_ONE_TIME_PURPOSES, revokeUserSessions } from '@getstrata/core/auth/oneTimeToken';
import { hashPassword, verifyAccountPassword } from '@getstrata/core/auth/password';
import { isUniqueConstraintError } from '@getstrata/core/database/errors';
import { ConflictError, ValidationError } from '@getstrata/core/errors/http';
import { appLogger } from '@getstrata/core/logging/logger';
import { transportErrorCodes } from '@getstrata/core/mail/mailer';
import { emailRule, required, stringRule, validateObject } from '@getstrata/core/validation/rules';

import {
	acceptWorkspaceInvite,
	changeWorkspaceMember,
	delayInvitationMail,
	listWorkspaceInvitations,
	WORKSPACE_INVITATION_DAYS,
	type WorkspaceCommand,
} from '../membershipService';

import {
	type createAccountAccess,
	deferAuthEffect,
	establishedTenantId,
	runAuthTransaction,
} from './accountAccess';
import type { createAccountCredentials } from './accountCredentials';
import { deliverAccountMail, logWithoutFailing } from './accountDelivery';
import type { AccountDirectoryDefinition, AccountRecord } from './accountDirectory';
import type {
	AccountFlowContext,
	AccountPrincipal,
	AccountQueries,
	AccountRequestPorts,
	AccountSettings,
	Refused,
} from './accountFlows';
import type { createAccountMail } from './accountMail';
import { assertNewPassword, isPasswordProof } from './accountPassword';
import { registerAccount } from './accountWorkflows';

const ACCOUNT_PROFILE_RESERVED_COLUMNS = new Set([
	'id',
	'name',
	'email',
	'email_lookup',
	'password',
	'is_admin',
	'is_active',
	'auth_version',
	'tenant_id',
	'mfa_enabled',
	'mfa_secret',
	'mfa_recovery_codes',
	'mfa_last_totp_step',
	'session_valid_after',
	'email_verified_at',
	'created_at',
	'updated_at',
]);

export function createAccountProfile(
	context: Pick<AccountFlowContext, 'mail' | 'runInTenant' | 'workspace'> &
		AccountQueries<'directory' | 'emailColumns' | 'emailIdentifier' | 'revealEmail'> &
		AccountSettings<'appUrl' | 'enterpriseSsoRequired' | 'registrationEnabled'>,
	{
		user: User,
		oneTimeToken: OneTimeToken,
	}: Pick<AccountDirectoryDefinition['models'], 'oneTimeToken' | 'user'>,
	{ tenantColumn }: Pick<AccountDirectoryDefinition['schema'], 'tenantColumn'>,
	identity: Pick<
		ReturnType<typeof createAccountAccess>,
		'recordSuccess' | 'reserveCredential' | 'runAuthWrite' | 'withAccount'
	>,
	tokens: Pick<ReturnType<typeof createAccountCredentials>, 'createApiToken'>,
	mail: Pick<ReturnType<typeof createAccountMail>, 'prepareSignedAuthMail'>,
) {
	const { accounts, config } = context;

	/** Confirm a current password and hold the credential epoch through a sensitive mutation. */
	async function confirmCurrentAccount<T>(
		ports: AccountRequestPorts,
		request: Request,
		user: AccountPrincipal,
		password: string,
		work: (record: AccountRecord, selected: AccountRequestPorts) => Promise<T>,
	): Promise<T | Refused | { readonly status: 'unconfirmed' }> {
		return identity.withAccount(ports, Number(user.id), async (record, child) => {
			if (!record?.is_active || record.auth_version !== user.authVersion) {
				throw new ConflictError('Account changed. Sign in again.');
			}

			const { refused, refund } = await identity.reserveCredential(request, record.email);

			if (refused) {
				return { status: 'refused', response: refused };
			}

			if (!isPasswordProof(password) || !(await verifyAccountPassword(password, record.password))) {
				return { status: 'unconfirmed' };
			}

			const result = await work(record, child);

			await deferAuthEffect(child, refund);

			return result;
		});
	}

	/** The invited address, or null when the running keys cannot read it. */
	function invitedAddress(storedEmail: string): string | null {
		try {
			return accounts.revealEmail(storedEmail);
		} catch {
			return null;
		}
	}

	return {
		/**
		 * Public registration creates an account. Applications can opt into invitations for a
		 * public workspace or a detailed response for their own validated registration form.
		 */
		async register(
			ports: AccountRequestPorts,
			input: { readonly name: string; readonly email: string; readonly password: string },
			options: {
				readonly verificationLink?: string;
				readonly workspace?: 'invite';
				readonly profile?: Readonly<Record<string, unknown>>;
				readonly outcome?: 'detailed';
				/** Request an identity-only opaque token as part of the registration transaction. */
				readonly token?: { readonly name?: string; readonly expiresInDays?: number };
			} = {},
		): Promise<
			| { readonly status: 'disabled' | 'accepted' | 'duplicate' }
			| {
					readonly status: 'created';
					readonly id: number;
					readonly token?: string;
					readonly expiresAt?: Date;
			  }
		> {
			if (
				!config.registrationEnabled ||
				config.enterpriseSsoRequired(ports.established.tenant.id)
			) {
				return { status: 'disabled' };
			}

			if (options.token && options.outcome !== 'detailed') {
				throw new TypeError('Registration credentials require a detailed registration outcome.');
			}

			assertNewPassword(input.password);

			const { email, name } = input;

			const existing = await accounts.directory(ports).findByEmail(email);

			const hashed = await hashPassword(input.password);

			const duplicate = options.outcome === 'detailed' ? 'duplicate' : 'accepted';

			if (existing) {
				return { status: duplicate };
			}

			if (options.workspace === 'invite' && !context.workspace) {
				throw new TypeError('Registration invitations require a workspace application.');
			}

			const { verificationLink } = options;

			const registration = await registerAccount(ports, email, {
				write: (selected, identifier, work) =>
					identity.runAuthWrite(selected, accounts.emailIdentifier(identifier), work),
				transaction: runAuthTransaction,
				create: async (child) => {
					const users = child.database.model(User);

					const profile = { ...options.profile };

					const fillable: unknown = Reflect.get(User, '$fillable');

					if (
						Object.keys(profile).some(
							(field) =>
								ACCOUNT_PROFILE_RESERVED_COLUMNS.has(field) ||
								!Array.isArray(fillable) ||
								!fillable.includes(field),
						)
					) {
						throw new ValidationError('Registration profile contains an unsupported field.');
					}

					const created = await users.create(profile, {
						name,
						password: hashed,
						...accounts.emailColumns(email),
						is_admin: false,
						...(tenantColumn ? { tenant_id: establishedTenantId(child) } : {}),
					});

					const id = Number(created.get('id'));

					if (options.workspace === 'invite') {
						await child.database.execute({
							text: `INSERT INTO workspace_memberships (tenant_id, user_id, role, status)
								VALUES ($1, $2, 'member', 'invited')`,
							params: [establishedTenantId(child), id],
						});
					}

					const message =
						verificationLink === undefined
							? undefined
							: await mail.prepareSignedAuthMail(
									child,
									email,
									'Verify your email',
									verificationLink,
									AUTH_ONE_TIME_PURPOSES.emailVerify,
									id,
									{ id: String(id) },
								);

					const issued = options.token
						? await tokens.createApiToken(
								child,
								{ id },
								{
									name: options.token.name ?? 'Registration',
									expiresInDays: options.token.expiresInDays,
									abilities: [],
								},
							)
						: undefined;

					return { id, message, issued };
				},
				isUniqueViolation: isUniqueConstraintError,
				accountExists: async (selected, address) =>
					Boolean(await accounts.directory(selected).findByEmail(address)),
			});

			if (!registration) {
				return { status: duplicate };
			}

			const { id, message, issued } = registration;

			if (message) {
				await deferAuthEffect(ports, async () => {
					await deliverAccountMail(context.mail, message, 'Registration verification');
				});
			}

			return options.outcome === 'detailed'
				? { status: 'created', id, ...issued }
				: { status: 'accepted' };
		},

		/** Change a password after current-password proof and revoke outstanding reset links. */
		async changePassword(
			ports: AccountRequestPorts,
			request: Request,
			user: AccountPrincipal,
			input: { readonly currentPassword: string; readonly newPassword: string },
		) {
			assertNewPassword(input.newPassword);

			return confirmCurrentAccount(
				ports,
				request,
				user,
				input.currentPassword,
				async (record, child) => {
					const password = await hashPassword(input.newPassword);

					const account = await child.database.model(User).findOrFail(record.id);

					await account.set('password', password).save();
					await child.database
						.table(child.database.model(OneTimeToken).definition.table)
						.where({ purpose: AUTH_ONE_TIME_PURPOSES.passwordReset, user_id: record.id })
						.delete();
					await revokeUserSessions(child.database, record.id);
					identity.recordSuccess(child, 'account-password-change', 'password');

					return { status: 'changed' } as const;
				},
			);
		},

		/** Change an account's address, revoke credentials and start verification of the new address. */
		async changeEmail(
			ports: AccountRequestPorts,
			request: Request,
			user: AccountPrincipal,
			input: {
				readonly currentPassword: string;
				readonly newEmail: string;
				readonly verificationLink?: string;
			},
		) {
			const newEmail = input.newEmail.trim().toLowerCase();

			validateObject({ email: newEmail }, { email: [required(), stringRule(), emailRule()] });

			try {
				return await confirmCurrentAccount(
					ports,
					request,
					user,
					input.currentPassword,
					async (record, child) => {
						if (record.email === newEmail) {
							return { status: 'unchanged' } as const;
						}

						const account = await child.database.model(User).findOrFail(record.id);

						const { email, email_lookup } = accounts.emailColumns(newEmail);

						account.set('email', email).set('email_verified_at', null);

						if (email_lookup !== undefined) {
							account.set('email_lookup', email_lookup);
						}

						await account.save();
						await child.database
							.table(child.database.model(OneTimeToken).definition.table)
							.where({ user_id: record.id })
							.delete();
						await revokeUserSessions(child.database, record.id);

						if (input.verificationLink) {
							const message = await mail.prepareSignedAuthMail(
								child,
								newEmail,
								'Verify your email',
								input.verificationLink,
								AUTH_ONE_TIME_PURPOSES.emailVerify,
								record.id,
								{ id: String(record.id) },
							);

							await deferAuthEffect(child, async () => {
								await deliverAccountMail(context.mail, message, 'Email change verification');
							});
						}

						identity.recordSuccess(child, 'account-email-change', 'password');

						return { status: 'changed' } as const;
					},
				);
			} catch (error) {
				if (
					!isUniqueConstraintError(error) ||
					!(await accounts.directory(ports).findByEmail(newEmail))
				) {
					throw error;
				}

				return { status: 'duplicate' } as const;
			}
		},

		/**
		 * A membership change by a workspace administrator. An invitation is answered alike
		 * whether or not the address has an account, and is mailed either way once the change
		 * commits; a failed delivery is logged and the invitation stands. Inviting again sends once
		 * the address's mail claim has lapsed: five minutes after a refused delivery, an hour
		 * after an accepted one.
		 */
		async changeWorkspaceMembership(
			ports: AccountRequestPorts,
			actor: AuthUser,
			command: WorkspaceCommand,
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

			const mailDue = await changeWorkspaceMember(ports.database, actor, {
				action: command.action,
				role: command.role,
				emailLookup,
				storedEmail: accounts.emailColumns(address).email,
			});

			if (mailDue) {
				const origin = new URL(config.appUrl);

				if (ports.established.workspaceHostname) {
					origin.hostname = ports.established.workspaceHostname;
				}

				const subject = 'You have been invited to a workspace';

				const tenantId = ports.established.tenant.id;

				await deferAuthEffect(ports, async () => {
					const delivered = await deliverAccountMail(
						context.mail,
						{
							to: address,
							subject,
							body: `${subject}\n\nYou can join the workspace "${ports.established.tenant.slug}". Sign in or register with this address, verify it and accept the invitation within ${WORKSPACE_INVITATION_DAYS} days.\n\n${origin.origin}\n`,
						},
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
						// The claim lapses with its window; the invitation is already recorded.
						logWithoutFailing(() =>
							appLogger.error('Workspace invitation mail claim not shortened', {
								codes: transportErrorCodes(error),
							}),
						);
					}
				});
			}

			return true;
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

		/** A verified account can accept its invitation on the workspace's selected host. */
		async acceptWorkspaceInvitation(ports: AccountRequestPorts, user: AccountPrincipal) {
			if (!context.workspace) {
				throw new TypeError('Membership invitations require a workspace application.');
			}

			return identity.withAccount(ports, Number(user.id), (record, child) => {
				if (!record || record.auth_version !== user.authVersion) {
					throw new ConflictError('Account changed. Sign in again.');
				}

				return acceptWorkspaceInvite(
					child.database,
					{
						id: record.id,
						isActive: record.is_active,
						authVersion: record.auth_version,
						emailVerifiedAt: record.email_verified_at,
					},
					establishedTenantId(child),
				);
			});
		},
	};
}
