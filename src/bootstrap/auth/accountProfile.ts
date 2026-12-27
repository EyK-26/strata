import { revokeUserSessions } from '#core/auth/oneTimeToken';
import { hashPassword, verifyAccountPassword } from '#core/auth/password';
import { isUniqueConstraintError } from '#core/database/errors';
import { ConflictError, ValidationError } from '#core/errors/http';
import { rule, validateObject } from '#core/validation/rules';

import {
	type createAccountAccess,
	deferAuthEffect,
	establishedTenantId,
	runAuthTransaction,
} from './accountAccess';
import type { createAccountCredentials } from './accountCredentials';
import { deliverAccountMail } from './accountDelivery';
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
	context: Pick<
		AccountFlowContext,
		'credentialAdmission' | 'dispatchAccountMail' | 'mail' | 'workspace'
	> &
		AccountQueries<'directory' | 'emailColumns' | 'emailIdentifier'> &
		AccountSettings<'appUrl' | 'enterpriseSsoRequired' | 'registrationEnabled'>,
	{ user: User }: Pick<AccountDirectoryDefinition['models'], 'user'>,
	{ tenantColumn }: Pick<AccountDirectoryDefinition['schema'], 'tenantColumn'>,
	identity: Pick<
		ReturnType<typeof createAccountAccess>,
		'recordSuccess' | 'reserveCredential' | 'runAuthWrite' | 'withAccount'
	>,
	tokens: Pick<ReturnType<typeof createAccountCredentials>, 'createApiToken'>,
	mail: Pick<
		ReturnType<typeof createAccountMail>,
		'prepareRegistrationNotice' | 'prepareVerificationMail'
	>,
) {
	const { accounts, config } = context;

	/** No caller waits for the mail server, so its answer says nothing about the address. */
	const mailAfterResponse = (
		ports: AccountRequestPorts,
		message: Parameters<typeof deliverAccountMail>[1],
		purpose: 'Registration verification' | 'Registration notice',
	) =>
		deferAuthEffect(ports, () =>
			context.dispatchAccountMail.send(() => deliverAccountMail(context.mail, message, purpose)),
		);

	/** Confirm a current password and hold the credential epoch through a sensitive mutation. */
	async function confirmCurrentAccount<T extends { readonly status: string }>(
		ports: AccountRequestPorts,
		request: Request,
		user: AccountPrincipal,
		password: string,
		work: (record: AccountRecord, selected: AccountRequestPorts) => Promise<T>,
	): Promise<T | Refused | { readonly status: 'unconfirmed' }> {
		return identity.withAccount(ports, user.id, async (record, child) => {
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

			// Asking after another account's address counts as an attempt, and so does a mail.
			if (result.status !== 'duplicate' && result.status !== 'pending') {
				await deferAuthEffect(child, refund);
			}

			return result;
		});
	}

	return {
		/**
		 * Public registration creates an account. Applications can opt into invitations for a
		 * public workspace or a detailed response for their own validated registration form.
		 * Without that response a taken address answers like a free one, and its owner is told.
		 */
		async register(
			ports: AccountRequestPorts,
			request: Request,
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

			const hashed = await hashPassword(input.password);

			// Counted for a free address too: both answers take the same steps.
			const limited = await context.credentialAdmission(
				request,
				email,
				undefined,
				'registration-notice',
			);

			const taken = async () => {
				if (options.outcome === 'detailed') {
					return { status: 'duplicate' } as const;
				}

				if (!limited) {
					const notice = await mail.prepareRegistrationNotice(ports, email);

					await mailAfterResponse(ports, notice, 'Registration notice');
				}

				return { status: 'accepted' } as const;
			};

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
							: await mail.prepareVerificationMail(child, email, verificationLink, id);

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
				return taken();
			}

			const { id, message, issued } = registration;

			if (message) {
				await mailAfterResponse(ports, message, 'Registration verification');
			}

			return options.outcome === 'detailed'
				? { status: 'created', id, ...issued }
				: { status: 'accepted' };
		},

		/** Changes the account's name, which ends nothing: it is not a credential. */
		async changeName(
			ports: AccountRequestPorts,
			user: AccountPrincipal,
			input: { readonly name: string },
		) {
			return identity.withAccount(ports, user.id, async (record, child) => {
				if (!record?.is_active || record.auth_version !== user.authVersion) {
					throw new ConflictError('Account changed. Sign in again.');
				}

				const account = await child.database.model(User).findOrFail(record.id);

				await account.set('name', input.name).save();
			});
		},

		/**
		 * Changes a password after proof of the current one, which ends the account's sessions,
		 * tokens and mailed links.
		 */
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
					await revokeUserSessions(child.database, record.id);
					identity.recordSuccess(child, 'account-password-change', 'password');

					return { status: 'changed' } as const;
				},
			);
		},

		/**
		 * Changes an account's address and revokes its credentials. With a verification link
		 * nothing changes yet: the link is mailed to the address asked for, and opening it does.
		 * Only the newest link works, so asking for the present address takes a change back.
		 */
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

			validateObject(
				{ email: newEmail },
				{ email: [rule.required(), rule.string(), rule.email()] },
			);

			return confirmCurrentAccount(
				ports,
				request,
				user,
				input.currentPassword,
				async (record, child) => {
					const unchanged = record.email === newEmail;

					if (!unchanged && (await accounts.directory(child).findByEmail(newEmail))) {
						return { status: 'duplicate' } as const;
					}

					if (input.verificationLink) {
						const message = await mail.prepareVerificationMail(
							child,
							newEmail,
							input.verificationLink,
							record.id,
						);

						await deferAuthEffect(child, async () => {
							await deliverAccountMail(context.mail, message, 'Email change verification');
						});

						return { status: 'pending' } as const;
					}

					if (unchanged) {
						return { status: 'unchanged' } as const;
					}

					const account = await child.database.model(User).findOrFail(record.id);

					await account
						.mergeAttributes({ ...accounts.emailColumns(newEmail), email_verified_at: null })
						.save();
					await revokeUserSessions(child.database, record.id);
					identity.recordSuccess(child, 'account-email-change', 'password');

					return { status: 'changed' } as const;
				},
			);
		},
	};
}
