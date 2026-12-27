import {
	AUTH_ONE_TIME_PURPOSES,
	consumeOneTimeToken,
	generateOneTimeToken,
	hashOneTimeToken,
	revokeUserSessions,
} from '#core/auth/oneTimeToken';
import { hashPassword } from '#core/auth/password';
import { absoluteTemporarySignedUrl } from '#core/http/signedUrl';
import { frameworkText, visitorText } from '#core/language/language';
import type { FrameworkText } from '#core/language/translate';

import {
	authTimestamp,
	type createAccountAccess,
	deferAuthEffect,
	runAuthTransaction,
} from './accountAccess';
import { deliverAccountMail } from './accountDelivery';
import { type AccountDirectoryDefinition, readStored } from './accountDirectory';
import type {
	AccountFlowContext,
	AccountPrincipal,
	AccountQueries,
	AccountRequestPorts,
	AccountSettings,
	Refused,
} from './accountFlows';
import { isNewPassword, newPasswordRule } from './accountPassword';
import {
	completeAccountToken,
	deliverPasswordResetMail,
	prepareAccountMail,
	requestAccountMail,
} from './accountWorkflows';
import { replaceCredentials } from './replaceCredentials';

export function createAccountMail(
	context: Pick<
		AccountFlowContext,
		| 'credentialAdmission'
		| 'dispatchAccountMail'
		| 'events'
		| 'mail'
		| 'workspace'
		| 'workspaceOrigin'
	> &
		AccountQueries<
			'directory' | 'emailColumns' | 'storedEmailColumns' | 'revealEmail' | 'runWithLockedAuthUser'
		> &
		AccountSettings<'appUrl' | 'enterpriseSsoRequired' | 'signatureSecret' | 'tokenPepper'>,
	{
		user: User,
		oneTimeToken: OneTimeToken,
	}: Pick<AccountDirectoryDefinition['models'], 'oneTimeToken' | 'user'>,
	schema: Pick<AccountDirectoryDefinition['schema'], 'passkeys'>,
	identity: Pick<
		ReturnType<typeof createAccountAccess>,
		'recordSuccess' | 'runAuthWrite' | 'withAccount'
	>,
) {
	const { events, accounts, config } = context;

	const pepper = config.tokenPepper;

	const originOf = async (ports: AccountRequestPorts) =>
		context.workspace
			? context.workspaceOrigin(ports.established.tenant, ports.established.workspaceHostname)
			: new URL(config.appUrl);

	/** Tells the owner of an address that somebody tried to register it again. */
	async function prepareRegistrationNotice(ports: AccountRequestPorts, to: string) {
		const { origin } = await originOf(ports);

		// Made now, in the language of the request: delivery comes after it.
		const subject = frameworkText('You already have an account');

		const tried = frameworkText(
			'Somebody tried to create an account with this email address. It already has one, and nothing about it changed.',
		);

		const next = frameworkText(
			'If it was you, sign in at :url. If you do not remember your password, ask for a password reset there.',
			{ url: origin },
		);

		return { to, subject, body: `${subject}\n\n${tried}\n\n${next}\n` };
	}

	async function prepareSignedAuthMail(
		ports: AccountRequestPorts,
		to: string,
		subject: FrameworkText,
		path: string,
		purpose: string,
		userId: number,
	) {
		const tenant = context.workspace ? ports.established.tenant : undefined;

		const origin = await originOf(ports);

		return prepareAccountMail(
			ports,
			{
				to,
				subject,
				path,
				purpose,
				userId,
				...(purpose === AUTH_ONE_TIME_PURPOSES.emailVerify
					? {
							extra: { id: String(userId), address: hashOneTimeToken(to, pepper) },
							note: 'Sign in to your account first, then use this link.',
						}
					: { extra: { email: to } }),
			},
			{
				issue: () => generateOneTimeToken(pepper),
				store: (selected, token) =>
					identity.runAuthWrite(selected, token.userId, async (child) => {
						await child.database
							.table(child.database.model(OneTimeToken).definition.table)
							.where({ user_id: token.userId, purpose: token.purpose })
							.delete();
						await child.database.model(OneTimeToken).create({
							purpose: token.purpose,
							user_id: token.userId,
							token_hash: token.hash,
							expires_at: authTimestamp(child, token.expiresAt),
							// What a verification link proves, and a change of address sets.
							...(purpose === AUTH_ONE_TIME_PURPOSES.emailVerify
								? { email: accounts.storedEmailColumns(to).email }
								: {}),
						});
					}),
				sign: (link, ttl, parameters) =>
					absoluteTemporarySignedUrl(link, ttl, parameters, origin.href, config.signatureSecret, {
						workspace: tenant?.id,
					}),
			},
		);
	}

	/** A link that proves `to` for the account, and makes it the account's address. */
	const prepareVerificationMail = (
		ports: AccountRequestPorts,
		to: string,
		path: string,
		userId: number,
	) =>
		prepareSignedAuthMail(
			ports,
			to,
			'Verify your email',
			path,
			AUTH_ONE_TIME_PURPOSES.emailVerify,
			userId,
		);

	/** The account a link is for, and the address it proves: for a verification, the mailed one. */
	async function consumeSignedAuthToken(
		ports: AccountRequestPorts,
		request: Request,
		purpose: string,
	): Promise<{ userId: number; address: string; changed: boolean } | null> {
		const parameters = new URL(request.url).searchParams;

		const token = parameters.get('token');

		if (!token) {
			return null;
		}

		return identity.runAuthWrite(ports, hashOneTimeToken(token, pepper), async (selected) => {
			const candidate = await selected.database
				.model(OneTimeToken)
				.where({ purpose, token_hash: hashOneTimeToken(token, pepper) })
				.first();

			if (!candidate) {
				return null;
			}

			return identity.withAccount(
				selected,
				Number(candidate.get('user_id')),
				async (account, child) => {
					const verification = purpose === AUTH_ONE_TIME_PURPOSES.emailVerify;

					const address = verification
						? readStored(accounts.revealEmail, candidate.get('email'))
						: parameters.get('email');

					const changed = address !== account?.email;

					if (
						!account?.is_active ||
						!address ||
						// A reset proves the account's address alone; a verification moves to a free one.
						(changed && (!verification || (await accounts.directory(child).findByEmail(address))))
					) {
						return null;
					}

					const userId = await consumeOneTimeToken(child.database, purpose, token, pepper);

					return userId === null ? null : { userId, address, changed };
				},
			);
		});
	}

	return {
		prepareRegistrationNotice,
		prepareVerificationMail,
		methods: {
			/**
			 * A neutral password reset request: the response is the same for every address, and the
			 * account work runs after the response in its own execution.
			 */
			async requestPasswordReset(
				ports: AccountRequestPorts,
				request: Request,
				email: string,
				options: { readonly link: string },
			): Promise<Refused | { readonly status: 'accepted' }> {
				const refusal = await context.credentialAdmission(
					request,
					email,
					undefined,
					'recovery-request',
				);

				if (refusal) {
					return { status: 'refused', response: refusal };
				}

				if (config.enterpriseSsoRequired(ports.established.tenant.id)) {
					return { status: 'accepted' };
				}

				context.dispatchAccountMail(ports.established.tenant.id, async (persistence) => {
					const candidate = await accounts.directory(persistence).findByEmail(email);

					if (!candidate) {
						return;
					}

					const message = await accounts.runWithLockedAuthUser(
						persistence,
						candidate.id,
						(account, child) =>
							account?.is_active && account.email === email
								? prepareSignedAuthMail(
										{ ...child, established: ports.established },
										email,
										'Reset your password',
										options.link,
										AUTH_ONE_TIME_PURPOSES.passwordReset,
										account.id,
									)
								: Promise.resolve(undefined),
					);

					if (message) {
						await deliverPasswordResetMail(context.mail, message);
					}
				});

				return { status: 'accepted' };
			},

			/**
			 * Completes a signed reset link: one proof sets one password and ends every session.
			 * It proves the address of an unverified account.
			 */
			async resetPassword(
				ports: AccountRequestPorts,
				request: Request,
				input: { readonly email: string | null; readonly password: unknown },
			): Promise<
				| Refused
				| { readonly status: 'invalid' | 'reset' }
				| { readonly status: 'invalid-password'; readonly message: string }
			> {
				const refused = await context.credentialAdmission(
					request,
					input.email,
					undefined,
					'recovery-complete',
				);

				if (refused) {
					return { status: 'refused', response: refused };
				}

				if (config.enterpriseSsoRequired(ports.established.tenant.id)) {
					return { status: 'invalid' };
				}

				const { password } = input;

				if (!isNewPassword(password)) {
					events.record('password-reset', 'denied', 'signed-link');

					const message = String(newPasswordRule(password, visitorText('password'), {}));

					return { status: 'invalid-password', message };
				}

				if (!input.email) {
					events.record('password-reset', 'denied', 'signed-link');

					return { status: 'invalid' };
				}

				const hashed = await hashPassword(password);

				const completed = await completeAccountToken(
					ports,
					request,
					AUTH_ONE_TIME_PURPOSES.passwordReset,
					{
						transaction: runAuthTransaction,
						consume: consumeSignedAuthToken,
						update: (selected, { userId }) =>
							identity.runAuthWrite(selected, userId, (child) =>
								replaceCredentials(child, User, schema, userId, hashed),
							),
					},
				);

				if (completed) {
					identity.recordSuccess(ports, 'password-reset', 'signed-link');
				} else {
					events.record('password-reset', 'denied', 'signed-link');
				}

				return completed ? { status: 'reset' } : { status: 'invalid' };
			},

			/**
			 * Completes a signed verification link, for the signed-in account it names alone: the
			 * account's address is then the one the link was mailed to, verified. A new address
			 * ends every session and mailed link of the account.
			 */
			async verifyEmail(
				ports: AccountRequestPorts,
				request: Request,
			): Promise<{ readonly status: 'verified' | 'changed' | 'invalid' | 'other-account' }> {
				const { user } = ports.established.auth;

				const parameters = new URL(request.url).searchParams;

				if (!user || parameters.get('id') !== String(user.id)) {
					return { status: 'other-account' };
				}

				const completed = await completeAccountToken(
					ports,
					request,
					AUTH_ONE_TIME_PURPOSES.emailVerify,
					{
						transaction: runAuthTransaction,
						consume: consumeSignedAuthToken,
						update: (selected, { userId, address, changed }) =>
							identity.runAuthWrite(selected, userId, async (child) => {
								const account = await child.database.model(User).findOrFail(userId);

								await account
									.mergeAttributes({
										...(changed ? accounts.emailColumns(address) : {}),
										email_verified_at: authTimestamp(child),
									})
									.save();

								if (changed) {
									await revokeUserSessions(child.database, userId);
								}
							}),
					},
				);

				if (completed === null) {
					// Already proven, by an earlier click, a reset or an invitation. The principal of a token
					// carries no address, so the account is read.
					const proven = await identity.withAccount(ports, user.id, async (account) =>
						Boolean(
							account?.email_verified_at &&
							account.email &&
							parameters.get('address') === hashOneTimeToken(account.email, pepper),
						),
					);

					if (proven) {
						return { status: 'verified' };
					}

					events.record('email-verification', 'denied', 'signed-link');

					return { status: 'invalid' };
				}

				identity.recordSuccess(ports, 'email-verification', 'signed-link');

				if (!completed.changed) {
					return { status: 'verified' };
				}

				identity.recordSuccess(ports, 'account-email-change', 'signed-link');

				return { status: 'changed' };
			},

			/**
			 * Sends a new verification link to the signed-in account. Throws a ConflictError when
			 * the account changed since the credential was issued.
			 */
			async sendVerification(
				ports: AccountRequestPorts,
				request: Request,
				user: AccountPrincipal,
				options: { readonly link: string },
			): Promise<Refused | { readonly status: 'accepted' }> {
				const refused = await requestAccountMail<AccountRequestPorts>(request, user, {
					admit: context.credentialAdmission,
					// Only an email target looks the account up; a principal names its id.
					lookup: accounts.directory(ports).findByEmail,
					lock: (id, work) => identity.withAccount(ports, id, work),
					issue: async (child, id, email) => {
						const message = await prepareVerificationMail(child, email, options.link, id);

						await deferAuthEffect(child, async () => {
							await deliverAccountMail(context.mail, message, 'Verification resend');
						});
					},
				});

				return refused ? { status: 'refused', response: refused } : { status: 'accepted' };
			},
		},
	};
}
