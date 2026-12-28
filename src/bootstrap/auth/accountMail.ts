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
	accountChanged,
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
import { mailedLink } from './accountLinks';
import { isNewPassword, newPasswordRule } from './accountPassword';
import { replaceCredentials } from './replaceCredentials';

const LINK_TTL_SECONDS = 3600;

/** The account a link is for, and the address it proves: for a verification, the mailed one. */
interface LinkClaim {
	readonly userId: number;
	readonly address: string;
	readonly changed: boolean;
}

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
		AccountSettings<
			'appUrl' | 'enterpriseSsoRequired' | 'links' | 'signatureSecret' | 'tokenPepper'
		>,
	{
		user: User,
		oneTimeToken: OneTimeToken,
	}: Pick<AccountDirectoryDefinition['models'], 'oneTimeToken' | 'user'>,
	schema: Pick<AccountDirectoryDefinition['schema'], 'passkeys'>,
	identity: Pick<
		ReturnType<typeof createAccountAccess>,
		'recordSuccess' | 'runAuthWrite' | 'withAccount' | 'withPrincipal'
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
			{ url: mailedLink(origin, config.links.signIn, ports.established.tenant.slug) },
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
		const { origin } = await originOf(ports);

		const verification = purpose === AUTH_ONE_TIME_PURPOSES.emailVerify;

		const token = generateOneTimeToken(pepper);

		await identity.runAuthWrite(ports, userId, async ({ database }) => {
			const tokens = database.model(OneTimeToken);

			await database.table(tokens.definition.table).where({ user_id: userId, purpose }).delete();
			await tokens.create({
				purpose,
				user_id: userId,
				token_hash: token.hash,
				expires_at: new Date(Date.now() + LINK_TTL_SECONDS * 1000).toISOString(),
				// What a verification link proves, and a change of address sets.
				...(verification ? { email: accounts.storedEmailColumns(to).email } : {}),
			});
		});

		const link = absoluteTemporarySignedUrl(
			path,
			LINK_TTL_SECONDS,
			{
				...(verification
					? { id: String(userId), address: hashOneTimeToken(to, pepper) }
					: { email: to }),
				token: token.plain,
			},
			origin,
			config.signatureSecret,
			{ workspace: context.workspace ? ports.established.tenant.id : undefined },
		);

		// Made now, in the language of the request: delivery may come after it.
		const title = frameworkText(subject);

		const note = verification
			? `${frameworkText('Sign in to your account first, then use this link.')}\n\n`
			: '';

		const shown = mailedLink(
			link,
			verification ? config.links.verifyEmail : config.links.resetPassword,
			ports.established.tenant.slug,
		);

		return { to, subject: title, body: `${title}\n\n${note}${shown}\n` };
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

	async function claimLink(
		ports: AccountRequestPorts,
		request: Request,
		purpose: string,
	): Promise<LinkClaim | null> {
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

	/** Spends a link and makes the change it proves together: a failed change leaves it good. */
	function completeLink(
		ports: AccountRequestPorts,
		request: Request,
		purpose: string,
		change: (child: AccountRequestPorts, claim: LinkClaim) => Promise<void>,
	): Promise<LinkClaim | null> {
		return runAuthTransaction(ports, async (selected) => {
			const claim = await claimLink(selected, request, purpose);

			if (claim) {
				await identity.runAuthWrite(selected, claim.userId, (child) => change(child, claim));
			}

			return claim;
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
						await deliverAccountMail(context.mail, message, 'Password reset');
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

				const completed = await completeLink(
					ports,
					request,
					AUTH_ONE_TIME_PURPOSES.passwordReset,
					(child, { userId }) => replaceCredentials(child, User, schema, userId, hashed),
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

				const completed = await completeLink(
					ports,
					request,
					AUTH_ONE_TIME_PURPOSES.emailVerify,
					async (child, { userId, address, changed }) => {
						const account = await child.database.model(User).findOrFail(userId);

						await account
							.mergeAttributes({
								...(changed ? accounts.emailColumns(address) : {}),
								email_verified_at: new Date().toISOString(),
							})
							.save();

						if (changed) {
							await revokeUserSessions(child.database, userId);
						}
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
				return identity.withPrincipal(ports, user, async (account, child) => {
					if (!account.email) {
						throw accountChanged();
					}

					const refused = await context.credentialAdmission(request, account.email);

					if (refused) {
						return { status: 'refused', response: refused };
					}

					if (!account.email_verified_at) {
						const message = await prepareVerificationMail(
							child,
							account.email,
							options.link,
							account.id,
						);

						await deferAuthEffect(child, async () => {
							await deliverAccountMail(context.mail, message, 'Verification resend');
						});
					}

					return { status: 'accepted' };
				});
			},
		},
	};
}
