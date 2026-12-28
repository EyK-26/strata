import { revokeUserSessions } from '#core/auth/oneTimeToken';
import { hashPassword, verifyAccountPassword } from '#core/auth/password';
import { ConflictError } from '#core/errors/http';
import type { MailMessage } from '#core/mail/mailer';
import { rule, validateObject } from '#core/validation/rules';

import {
	addressTaken,
	type createAccountAccess,
	deferAuthEffect,
	establishedTenantId,
} from './accountAccess';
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

export function createAccountProfile(
	context: Pick<AccountFlowContext, 'credentialAdmission' | 'dispatchAccountMail' | 'mail'> &
		AccountQueries<'directory' | 'emailColumns' | 'emailIdentifier' | 'newAccountColumns'> &
		AccountSettings<'appUrl' | 'enterpriseSsoRequired' | 'registrationEnabled'>,
	{ user: User }: Pick<AccountDirectoryDefinition['models'], 'user'>,
	identity: Pick<
		ReturnType<typeof createAccountAccess>,
		'recordSuccess' | 'reserveCredential' | 'runAuthWrite' | 'withAccount'
	>,
	mail: Pick<
		ReturnType<typeof createAccountMail>,
		'prepareRegistrationNotice' | 'prepareVerificationMail'
	>,
) {
	const { accounts, config } = context;

	/** No caller waits for the mail server, so its answer says nothing about the address. */
	const mailAfterResponse = (
		ports: AccountRequestPorts,
		message: MailMessage,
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
		 * Public registration creates an account. A taken address answers like a free one, and its
		 * owner is told.
		 */
		async register(
			ports: AccountRequestPorts,
			request: Request,
			input: { readonly name: string; readonly email: string; readonly password: string },
			{ verificationLink }: { readonly verificationLink?: string } = {},
		): Promise<{ readonly status: 'disabled' | 'accepted' }> {
			const tenantId = establishedTenantId(ports);

			if (!config.registrationEnabled || config.enterpriseSsoRequired(tenantId)) {
				return { status: 'disabled' };
			}

			assertNewPassword(input.password);

			const { email, name } = input;

			const password = await hashPassword(input.password);

			// Counted for a free address too: both answers take the same steps.
			const limited = await context.credentialAdmission(
				request,
				email,
				undefined,
				'registration-notice',
			);

			let verification: MailMessage | undefined;

			try {
				verification = await identity.runAuthWrite(
					ports,
					accounts.emailIdentifier(email),
					async (child) => {
						const created = await child.database
							.model(User)
							.create({}, { ...accounts.newAccountColumns(tenantId, email, name), password });

						return verificationLink === undefined
							? undefined
							: mail.prepareVerificationMail(
									child,
									email,
									verificationLink,
									Number(created.get('id')),
								);
					},
				);
			} catch (error) {
				if (!(await addressTaken(context, ports, email, error))) {
					throw error;
				}

				if (!limited) {
					const notice = await mail.prepareRegistrationNotice(ports, email);

					await mailAfterResponse(ports, notice, 'Registration notice');
				}

				return { status: 'accepted' };
			}

			if (verification) {
				await mailAfterResponse(ports, verification, 'Registration verification');
			}

			return { status: 'accepted' };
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
