import {
	AUTH_ONE_TIME_PURPOSES,
	consumeOneTimeToken,
	generateOneTimeToken,
	hashOneTimeToken,
	revokeUserSessions,
} from '@getstrata/core/auth/oneTimeToken';
import { hashPassword } from '@getstrata/core/auth/password';
import { absoluteTemporarySignedUrl } from '@getstrata/core/http/signedUrl';

import {
	authTimestamp,
	type createAccountAccess,
	deferAuthEffect,
	establishedTenantId,
	runAuthTransaction,
} from './accountAccess';
import { deliverAccountMail } from './accountDelivery';
import type { AccountDirectoryDefinition } from './accountDirectory';
import type {
	AccountFlowContext,
	AccountPrincipal,
	AccountQueries,
	AccountRequestPorts,
	AccountSettings,
	Refused,
} from './accountFlows';
import { isNewPassword } from './accountPassword';
import {
	completeAccountToken,
	deliverPasswordResetMail,
	prepareAccountMail,
	requestAccountMail,
} from './accountWorkflows';
import { forgetPasskeys } from './passkeys';

export function createAccountMail(
	context: Pick<
		AccountFlowContext,
		'credentialAdmission' | 'dispatchPasswordReset' | 'events' | 'mail' | 'workspace'
	> &
		AccountQueries<'directory' | 'runWithLockedAuthUser'> &
		AccountSettings<'appUrl' | 'enterpriseSsoRequired' | 'signatureSecret' | 'tokenPepper'>,
	{
		user: User,
		oneTimeToken: OneTimeToken,
	}: Pick<AccountDirectoryDefinition['models'], 'oneTimeToken' | 'user'>,
	{ passkeys }: Pick<AccountDirectoryDefinition['schema'], 'passkeys'>,
	identity: Pick<
		ReturnType<typeof createAccountAccess>,
		'recordSuccess' | 'runAuthWrite' | 'withAccount'
	>,
) {
	const { events, accounts, config } = context;

	const pepper = config.tokenPepper;

	async function prepareSignedAuthMail(
		ports: AccountRequestPorts,
		to: string,
		subject: string,
		path: string,
		purpose: string,
		userId: number,
		extra: Record<string, string> = {},
	) {
		const origin = new URL(config.appUrl);

		if (ports.established.workspaceHostname) {
			origin.hostname = ports.established.workspaceHostname;
		}

		if (context.workspace) {
			extra = { ...extra, workspace: String(establishedTenantId(ports)) };
		}

		return prepareAccountMail(
			ports,
			{
				to,
				subject,
				path,
				purpose,
				userId,
				extra:
					purpose === AUTH_ONE_TIME_PURPOSES.emailVerify
						? { ...extra, address: hashOneTimeToken(to, pepper) }
						: extra,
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
						});
					}),
				sign: (link, ttl, parameters) =>
					absoluteTemporarySignedUrl(link, ttl, parameters, origin.href, config.signatureSecret),
			},
		);
	}

	async function consumeSignedAuthToken(
		ports: AccountRequestPorts,
		request: Request,
		purpose: string,
	): Promise<number | null> {
		const parameters = new URL(request.url).searchParams;

		const token = parameters.get('token');

		if (
			!token ||
			(context.workspace && parameters.get('workspace') !== String(establishedTenantId(ports)))
		) {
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

					if (
						!account?.is_active ||
						!account.email ||
						(verification
							? account.email_verified_at ||
								parameters.get('address') !== hashOneTimeToken(account.email, pepper)
							: parameters.get('email') !== account.email)
					) {
						return null;
					}

					const userId = await consumeOneTimeToken(child.database, purpose, token, pepper);

					if (userId !== null) {
						await child.database
							.table(child.database.model(OneTimeToken).definition.table)
							.where({ purpose, user_id: userId, ...(verification ? { consumed_at: null } : {}) })
							.delete();
					}

					return userId;
				},
			);
		});
	}

	return {
		prepareSignedAuthMail,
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

				context.dispatchPasswordReset(ports.established.tenant.id, async (persistence) => {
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
										{ email },
									)
								: Promise.resolve(undefined),
					);

					if (message) {
						await deliverPasswordResetMail(context.mail, message);
					}
				});

				return { status: 'accepted' };
			},

			/** Completes a signed reset link: one proof sets one password and ends every session. */
			async resetPassword(
				ports: AccountRequestPorts,
				request: Request,
				input: { readonly email: string | null; readonly password: unknown },
			): Promise<Refused | { readonly status: 'invalid' | 'invalid-password' | 'reset' }> {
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

					return { status: 'invalid-password' };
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
						consume: (selected, link, purpose) => consumeSignedAuthToken(selected, link, purpose),
						update: (selected, userId) =>
							identity.runAuthWrite(selected, userId, async (child) => {
								const user = await child.database
									.model(User)
									.where({ id: userId })
									.lockForUpdate()
									.findOrFail(userId);

								if (passkeys) {
									await forgetPasskeys(child.database, userId);
								}

								await user.set('password', hashed).save();
								await revokeUserSessions(child.database, userId);
							}),
					},
				);

				if (completed) {
					identity.recordSuccess(ports, 'password-reset', 'signed-link');
				} else {
					events.record('password-reset', 'denied', 'signed-link');
				}

				return completed ? { status: 'reset' } : { status: 'invalid' };
			},

			/** Completes a signed email verification link. */
			async verifyEmail(
				ports: AccountRequestPorts,
				request: Request,
			): Promise<
				| { readonly status: 'verified'; readonly matchesBrowserSession: boolean }
				| { readonly status: 'invalid' }
			> {
				const verifiedUserId = await completeAccountToken(
					ports,
					request,
					AUTH_ONE_TIME_PURPOSES.emailVerify,
					{
						transaction: runAuthTransaction,
						consume: (selected, link, purpose) => consumeSignedAuthToken(selected, link, purpose),
						update: (selected, userId) =>
							identity.runAuthWrite(selected, userId, async (child) => {
								const user = await child.database.model(User).findOrFail(userId);

								await user.set('email_verified_at', authTimestamp(child)).save();
							}),
					},
				);

				if (verifiedUserId === null) {
					events.record('email-verification', 'denied', 'signed-link');

					return { status: 'invalid' };
				}

				identity.recordSuccess(ports, 'email-verification', 'signed-link');
				const { credentialSource, user } = ports.established.auth;

				return {
					status: 'verified',
					matchesBrowserSession:
						credentialSource === 'session' &&
						user !== null &&
						String(user.id) === String(verifiedUserId),
				};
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
						const message = await prepareSignedAuthMail(
							child,
							email,
							'Verify your email',
							options.link,
							AUTH_ONE_TIME_PURPOSES.emailVerify,
							id,
							{ id: String(id) },
						);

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
