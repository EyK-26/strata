import { randomBytes } from 'node:crypto';

import type { AuthUser } from '@getstrata/core/auth/authContext';
import {
	clearIntendedUrlCookie,
	type IntendedUrlCookieOptions,
	readIntendedUrl,
} from '@getstrata/core/auth/intendedUrlCookie';
import {
	AUTH_ONE_TIME_PURPOSES,
	consumeOneTimeToken,
	generateOneTimeToken,
	hashOneTimeToken,
	revokeUserSessions,
} from '@getstrata/core/auth/oneTimeToken';
import { hashPassword, verifyPassword } from '@getstrata/core/auth/password';
import { createPasswordConfirmCookie } from '@getstrata/core/auth/passwordConfirmCookie';
import {
	completePasswordLogin,
	persistAcceptedTotpStep,
	persistConsumedRecoveryHash,
} from '@getstrata/core/auth/passwordLogin';
import { hashApiToken } from '@getstrata/core/auth/tokenHash';
import type { SelectedSession } from '@getstrata/core/contracts/persistence';
import type { MfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import { isUniqueConstraintError } from '@getstrata/core/database/errors';
import { ConflictError } from '@getstrata/core/errors/http';
import { absoluteTemporarySignedUrl } from '@getstrata/core/http/signedUrl';
import type { CredentialAdmission } from '@getstrata/core/http/throttleMiddleware';
import type { MailSender } from '@getstrata/core/mail/mailer';
import { generateRecoveryCodes, hashRecoveryCode } from '@getstrata/core/security/recoveryCodes';
import type { AuthEvents } from '@getstrata/core/security/securityEvents';
import {
	buildOtpauthUrl,
	findTotpStep,
	generateTotpSecret,
	isValidTotpEnrollmentSecret,
} from '@getstrata/core/security/totp';

import type { createWorkspacePolicy } from '../membershipService';
import type { BusinessRequestPorts } from '../persistenceContracts';
import type { CookieSessionAuthManager } from '../web/session';

import type { AccountDirectoryDefinition, AccountRecord, AccountStore } from './accountDirectory';
import {
	authenticatePasswordAccount,
	completeAccountToken,
	deliverPasswordResetMail,
	grantTokenAbilities,
	type PasswordResetDispatcher,
	prepareAccountMail,
	registerAccount,
	requestAccountMail,
	withLoginAccount,
} from './accountWorkflows';
import { recordAuthEventAfterCommit } from './authEvents';
import { enterpriseIdentityBinding, type EnterpriseMechanism } from './enterpriseIdentity';
import { forgetPasskeys } from './passkeys';
import type { createAuthRuntimeConfig } from './runtimeConfig';

/** Request ports of an account workflow: the selected database, its policy and the tenant. */
export type AccountRequestPorts = Pick<BusinessRequestPorts, 'database' | 'policy' | 'established'>;

/** The signed pending-MFA proof between the password and the second-factor step. */
export interface PendingMfaProof {
	setCookie(userId: number, authVersion: number): string;
	clearCookie(): string;
	read(request: Request): { userId: number; authVersion: number } | null;
}

/** What the workflows are built from; `createAccountServices` assembles it. */
export interface AccountFlowContext {
	readonly config: ReturnType<typeof createAuthRuntimeConfig>;
	readonly events: AuthEvents;
	readonly mail: MailSender;
	readonly dispatchPasswordReset: PasswordResetDispatcher;
	readonly credentialAdmission: CredentialAdmission;
	readonly mfaSecrets: MfaSecretCodec;
	readonly accounts: AccountStore;
	readonly definition: AccountDirectoryDefinition;
	readonly roleAbilities: (role: string) => string[];
	readonly intendedUrl: IntendedUrlCookieOptions;
	readonly tokenTenant: boolean;
	readonly workspace?: ReturnType<typeof createWorkspacePolicy>;
	readonly session?: (ports: AccountRequestPorts) => CookieSessionAuthManager;
	readonly pendingMfa?: PendingMfaProof;
}

/** The outcome of a login an identity provider vouched for. */
export type SsoLoginOutcome =
	| { readonly status: 'not-provisioned' }
	| { readonly status: 'unavailable' }
	| { readonly status: 'denied' }
	| { readonly status: 'challenge'; readonly response: Response }
	| { readonly status: 'signed-in'; readonly response: Response };

/** The throttle refused the attempt; return its response unchanged. */
export type Refused = { readonly status: 'refused'; readonly response: Response };

/** A refused password login: the error is the one the JSON responses report. */
export type PasswordLoginDenial = {
	readonly status: 'denied';
	readonly error: 'invalid_credentials' | 'mfa_required' | 'mfa_invalid' | 'account_inactive';
};

/** An account identity as the request authenticated it. */
export type AccountPrincipal = Pick<AuthUser, 'id' | 'authVersion' | 'tokenId'>;

type LoginCredentials = {
	readonly email: string;
	readonly password: string;
	readonly mfa_code?: string;
};

type Mechanism = 'password' | 'mfa' | 'passkey' | 'saml' | 'github' | 'oidc';

/** Verifies the password prepared before the lock; absent when no password was given. */
type Verification = ((currentHash: string | null | undefined) => boolean) | undefined;

function redirectTo(path: string, status = 302): Response {
	return new Response(null, { status, headers: { location: path } });
}

/**
 * The account workflows every generated controller maps to JSON or to a browser response.
 * Each one owns its transactions, account locks, throttle refunds and security events, so the
 * controllers translate input and outcomes only.
 */
export function createAccountFlows(context: AccountFlowContext) {
	const { config, events, accounts, definition } = context;

	const { user: User, oneTimeToken: OneTimeToken, apiToken: ApiToken } = definition.models;

	const { mfa, tenantColumn, passkeys } = definition.schema;

	const pepper = config.tokenPepper;

	function withAuthDatabase<P extends AccountRequestPorts>(ports: P, database: SelectedSession): P {
		return { ...ports, database };
	}

	function runAuthTransaction<T>(
		ports: AccountRequestPorts,
		work: (child: AccountRequestPorts) => T | Promise<T>,
	): Promise<T> {
		return ports.database.transaction((database) => work(withAuthDatabase(ports, database)));
	}

	/** Runs `work` under the account's row lock, with ports of the same shape bound to it. */
	function withAccount<P extends AccountRequestPorts, T>(
		ports: P,
		id: number,
		work: (record: AccountRecord | null, child: P) => Promise<T>,
	): Promise<T> {
		return accounts.runWithLockedAuthUser(ports, id, (record, child) =>
			work(record, withAuthDatabase(ports, child.database)),
		);
	}

	function authTimestamp(ports: AccountRequestPorts, value = new Date()): string {
		return ports.database.dialect.timestampValue(value);
	}

	async function deferAuthEffect(
		ports: AccountRequestPorts,
		work: () => void | Promise<void>,
	): Promise<void> {
		if ('afterCommit' in ports.database) {
			ports.database.afterCommit(work);
		} else {
			await work();
		}
	}

	function establishedTenantId(ports: AccountRequestPorts): number {
		const id = ports.established.tenant?.id;

		if (!Number.isSafeInteger(id) || id <= 0) {
			throw new Error('Established tenant identity is required.');
		}

		return id;
	}

	function recordAuthRefusal(refusal: Response, mechanism: 'password' | 'mfa') {
		events.record('login', refusal.status === 429 ? 'rate-limited' : 'unavailable', mechanism);
	}

	async function reserveCredential(request: Request, account: string | null | undefined) {
		let refund: () => Promise<void> = async () => {};

		const refused = await context.credentialAdmission(request, account, (release) => {
			refund = release;
		});

		return { refused, refund };
	}

	function recordSuccess(
		ports: AccountRequestPorts,
		action: Parameters<AuthEvents['record']>[0],
		mechanism: Parameters<AuthEvents['record']>[2],
	) {
		recordAuthEventAfterCommit(ports.database, events, action, 'success', mechanism);
	}

	function runAuthWrite<T>(
		ports: AccountRequestPorts,
		identifier: string | number,
		work: (child: AccountRequestPorts) => Promise<T>,
	): Promise<T> {
		return accounts.withAuthIdentifier(ports, identifier, (database) =>
			work(withAuthDatabase(ports, database)),
		);
	}

	async function persistTotp(
		ports: AccountRequestPorts,
		userId: number,
		currentSecret: string | null | undefined,
		consumedStep: number | undefined,
	) {
		await runAuthWrite(ports, userId, async (child) => {
			await persistAcceptedTotpStep(child.database, userId, currentSecret, consumedStep);
		});
	}

	async function persistRecovery(
		ports: AccountRequestPorts,
		userId: number,
		currentRaw: string | null | undefined,
		consumedHash: string | undefined,
	) {
		await runAuthWrite(ports, userId, async (child) => {
			await persistConsumedRecoveryHash(child.database, userId, currentRaw, consumedHash);
		});
	}

	/** Verifies the password (prepared before the lock) and the second factor of a locked account. */
	function authenticatePassword(
		ports: AccountRequestPorts,
		record: AccountRecord | null,
		password: string,
		mfaCode: string | undefined,
		verification: Verification,
	) {
		return authenticatePasswordAccount(
			record,
			password,
			mfaCode,
			context.mfaSecrets,
			(account, hash) => persistRecovery(ports, account.id, account.mfa_recovery_codes, hash),
			{
				tokenPepper: pepper,
				verification,
				persistTotp: (account, step) => persistTotp(ports, account.id, account.mfa_secret, step),
			},
		);
	}

	/**
	 * Looks the account up by email, verifies the password before taking the lock, then runs
	 * `work` under the account lock. A missing account takes the same reads and lock.
	 */
	function withPasswordAccount<P extends AccountRequestPorts, T>(
		ports: P,
		email: string,
		password: string,
		work: (record: AccountRecord | null, child: P, verification: Verification) => Promise<T>,
	): Promise<T> {
		return withLoginAccount(
			ports,
			email,
			(selected) => accounts.directory(selected),
			(selected, id, locked) => withAccount(selected, id, locked),
			work,
			password,
		);
	}

	/** The second factor of an account another credential already proved. Persist it after. */
	function checkSecondFactor(record: AccountRecord, mfaCode: string | undefined) {
		return completePasswordLogin(record, { mfaCode }, context.mfaSecrets, pepper);
	}

	async function persistSecondFactor(
		ports: AccountRequestPorts,
		record: AccountRecord,
		result: { consumedRecoveryHash?: string; consumedTotpStep?: number },
	) {
		await persistRecovery(ports, record.id, record.mfa_recovery_codes, result.consumedRecoveryHash);
		await persistTotp(ports, record.id, record.mfa_secret, result.consumedTotpStep);
	}

	/** The abilities a new token may carry, or null without an active workspace membership. */
	async function tokenGrants(ports: AccountRequestPorts, record: AccountRecord) {
		return context.workspace
			? context.workspace.forIssuance(ports.database, ports.established.tenant.id, record)
			: context.roleAbilities(record.role);
	}

	async function createApiToken(
		ports: AccountRequestPorts,
		record: AccountRecord,
		token: { readonly name: string; readonly abilities: readonly string[] },
	) {
		const expiryDays = config.tokenExpiryDays;

		if (!ApiToken || expiryDays === null) {
			throw new TypeError('API tokens require the token guard and its token model.');
		}

		const plain = `strp_${randomBytes(24).toString('hex')}`;

		const expiresAt = new Date(Date.now() + expiryDays * 24 * 60 * 60 * 1000);

		await runAuthWrite(ports, record.id, async (child) => {
			await child.database.model(ApiToken).create({
				user_id: record.id,
				...(context.tokenTenant ? { tenant_id: child.established.tenant.id } : {}),
				name: token.name,
				token_hash: hashApiToken(plain, pepper),
				abilities: JSON.stringify(token.abilities),
				expires_at: authTimestamp(child, expiresAt),
			});
		});

		return { token: plain, expiresAt };
	}

	function sessionUser(record: AccountRecord) {
		return {
			id: record.id,
			name: record.name ?? record.email ?? '',
			email: record.email ?? '',
			is_admin: record.role === 'admin',
			is_active: record.is_active,
			auth_version: record.auth_version,
		};
	}

	function session(ports: AccountRequestPorts) {
		if (!context.session) {
			throw new TypeError('Session workflows require the session guard.');
		}

		return context.session(ports);
	}

	/** Starts a cookie session for an account whose credentials were proved under its lock. */
	async function startSession(ports: AccountRequestPorts, request: Request, record: AccountRecord) {
		const { setCookie } = await session(ports).signIn(sessionUser(record), { request });

		return setCookie;
	}

	async function signInBrowserSession(
		request: Request,
		ports: AccountRequestPorts,
		record: AccountRecord,
	) {
		const location = readIntendedUrl(request, context.intendedUrl) ?? '/';

		const signed = await session(ports).signInRedirect(sessionUser(record), location, 302, {
			request,
		});

		signed.headers.append('set-cookie', clearIntendedUrlCookie(context.intendedUrl));

		return signed;
	}

	function pendingMfa() {
		if (!context.pendingMfa) {
			throw new TypeError('The MFA challenge requires MFA and the session guard.');
		}

		return context.pendingMfa;
	}

	async function prepareSignedAuthMail(
		ports: AccountRequestPorts,
		to: string,
		subject: string,
		path: string,
		purpose: string,
		userId: number,
		extra: Record<string, string> = {},
	) {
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
					runAuthWrite(selected, token.userId, async (child) => {
						await child.database
							.model(OneTimeToken)
							.repository()
							.deleteWhere({ where: { user_id: token.userId, purpose: token.purpose } });
						await child.database.model(OneTimeToken).create({
							purpose: token.purpose,
							user_id: token.userId,
							token_hash: token.hash,
							expires_at: authTimestamp(child, token.expiresAt),
						});
					}),
				sign: (link, ttl, parameters) =>
					absoluteTemporarySignedUrl(link, ttl, parameters, config.appUrl, config.signatureSecret),
			},
		);
	}

	async function consumeSignedAuthToken(
		ports: AccountRequestPorts,
		request: Request,
		purpose: string,
	): Promise<number | null> {
		const token = new URL(request.url).searchParams.get('token') ?? '';

		if (!token) {
			return null;
		}

		return runAuthWrite(ports, hashOneTimeToken(token, pepper), async (selected) => {
			const candidate = await selected.database
				.model(OneTimeToken)
				.where({ purpose, token_hash: hashOneTimeToken(token, pepper) })
				.first();

			if (!candidate) {
				return null;
			}

			return withAccount(selected, Number(candidate.get('user_id')), async (account, child) => {
				const parameters = new URL(request.url).searchParams;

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
						.model(OneTimeToken)
						.repository()
						.deleteWhere({
							where: { purpose, user_id: userId, ...(verification ? { consumed_at: null } : {}) },
						});
				}

				return userId;
			});
		});
	}

	/** Under the account lock: replace every credential of an unverified account, then verify it. */
	async function claimUnverifiedAccount(ports: AccountRequestPorts, record: AccountRecord) {
		const unusable = await hashPassword(randomBytes(18).toString('hex'));

		if (passkeys) {
			await forgetPasskeys(ports.database, record.id);
		}

		await ports.database
			.model(User)
			.repository()
			.updateWhere(
				{
					password: unusable,
					email_verified_at: authTimestamp(ports),
					...(mfa
						? {
								mfa_enabled: false,
								mfa_secret: null,
								mfa_recovery_codes: null,
								mfa_last_totp_step: null,
							}
						: {}),
				},
				{ where: { id: record.id } },
			);
		await ports.database
			.model(OneTimeToken)
			.repository()
			.deleteWhere({ where: { user_id: record.id } });
		await revokeUserSessions(ports.database, record.id);

		return accounts.directory(ports).findByIdOrThrow(record.id);
	}

	async function passwordLogin<T, D>(
		ports: AccountRequestPorts,
		request: Request,
		credentials: LoginCredentials,
		complete: (
			record: AccountRecord,
			child: AccountRequestPorts,
			refund: () => Promise<void>,
		) => Promise<T>,
		onDenied: (
			denial: PasswordLoginDenial,
			record: AccountRecord | null,
			child: AccountRequestPorts,
			refund: () => Promise<void>,
		) => Promise<D>,
	): Promise<Refused | D | T> {
		const { email, password, mfa_code } = credentials;

		const { refused, refund } = await reserveCredential(request, email);

		if (refused) {
			recordAuthRefusal(refused, 'password');

			return { status: 'refused', response: refused };
		}

		return withPasswordAccount(ports, email, password, async (candidate, child, verification) => {
			const result = await authenticatePassword(child, candidate, password, mfa_code, verification);

			if (!result.ok) {
				return onDenied(
					{ status: 'denied', error: result.error },
					'user' in result ? result.user : null,
					child,
					refund,
				);
			}

			return complete(result.user, child, refund);
		});
	}

	/** JSON logins: a challenge refunds the attempt; every other denial keeps it. */
	async function deniedLogin(
		denial: PasswordLoginDenial,
		child: AccountRequestPorts,
		refund: () => Promise<void>,
	): Promise<PasswordLoginDenial> {
		const challenged = denial.error === 'mfa_required';

		events.record('login', challenged ? 'challenge' : 'denied', 'password');

		if (challenged) {
			await deferAuthEffect(child, refund);
		}

		return denial;
	}

	async function finishSsoLogin(
		ports: AccountRequestPorts,
		request: Request,
		record: AccountRecord,
		mechanism: EnterpriseMechanism | 'github',
	): Promise<SsoLoginOutcome> {
		if (context.pendingMfa && record.mfa_enabled) {
			const response = redirectTo('/login/mfa');
			response.headers.append(
				'set-cookie',
				context.pendingMfa.setCookie(record.id, record.auth_version),
			);
			events.record('login', 'challenge', mechanism);
			return { status: 'challenge', response };
		}

		const response = await signInBrowserSession(request, ports, record);
		recordSuccess(ports, 'login', mechanism);
		return { status: 'signed-in', response };
	}

	async function completeEnterpriseLogin(
		ports: AccountRequestPorts,
		request: Request,
		profile: {
			readonly email: string;
			readonly name: string;
			readonly providerScope?: string;
			readonly providerUserId?: string;
		},
		mechanism: EnterpriseMechanism,
	): Promise<SsoLoginOutcome> {
		const workspaceId = establishedTenantId(ports);
		if (
			workspaceId !== config.enterpriseWorkspaceId ||
			!profile.providerScope ||
			!profile.providerUserId
		) {
			events.record('login', 'denied', mechanism);
			return { status: 'denied' };
		}

		const { bindingKey, providerKey } = enterpriseIdentityBinding(
			workspaceId,
			mechanism,
			profile.providerScope,
			profile.providerUserId,
		);
		async function findBoundUser() {
			return runAuthWrite(ports, bindingKey, async ({ database }) => {
				const [owner] = await database.execute<{ user_id: number }>({
					text: 'SELECT user_id FROM auth_external_identities WHERE binding_key = $1 AND workspace_id = $2',
					params: [bindingKey, workspaceId],
				});
				return owner?.user_id;
			});
		}

		let id = await findBoundUser();
		const email = profile.email.trim().toLowerCase();
		if (
			id === undefined &&
			config.registrationEnabled &&
			email.length <= 254 &&
			!/\p{Cc}/u.test(email) &&
			/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)
		) {
			try {
				id = await runAuthTransaction(ports, async (transaction) => {
					const userId = await runAuthWrite(
						transaction,
						accounts.emailIdentifier(email),
						async (child) => {
							const user = await child.database.model(User).create(
								{
									name:
										profile.name
											.replace(/\p{Cc}/gu, '')
											.trim()
											.slice(0, 254) || email,
								},
								{
									...accounts.emailColumns(email),
									password: '',
									is_admin: false,
									email_verified_at: authTimestamp(child),
									...(tenantColumn ? { tenant_id: workspaceId } : {}),
								},
							);
							const userId = Number(user.get('id'));
							if (context.workspace) {
								await child.database.execute({
									text: "INSERT INTO workspace_memberships (tenant_id, user_id, role, status) VALUES ($1, $2, 'member', 'invited')",
									params: [workspaceId, userId],
								});
							}
							return userId;
						},
					);
					await runAuthWrite(transaction, bindingKey, ({ database }) =>
						database.execute({
							text: 'INSERT INTO auth_external_identities (binding_key, provider_key, workspace_id, user_id) VALUES ($1, $2, $3, $4)',
							params: [bindingKey, providerKey, workspaceId, userId],
						}),
					);
					return userId;
				});
			} catch (error) {
				if (!isUniqueConstraintError(error)) {
					throw error;
				}
				// The transaction rolled back. Only an unchanged binding may win a signup race.
				id = await findBoundUser();
			}
		}
		if (id === undefined) {
			events.record('login', 'denied', mechanism);
			return { status: 'not-provisioned' };
		}

		return withAccount(ports, id, async (record, child) => {
			if (!record?.is_active) {
				events.record('login', 'denied', mechanism);
				return { status: 'denied' };
			}
			return finishSsoLogin(child, request, record, mechanism);
		});
	}

	const flows = {
		/** Throttle-admitted email and password login that issues an API token. */
		async issueToken(
			ports: AccountRequestPorts,
			request: Request,
			credentials: LoginCredentials & {
				readonly tokenName: string;
				readonly abilities: readonly string[];
			},
		): Promise<
			| Refused
			| PasswordLoginDenial
			| { readonly status: 'membership-required' }
			| { readonly status: 'issued'; readonly token: string; readonly expiresAt: Date }
		> {
			return passwordLogin(
				ports,
				request,
				credentials,
				async (record, child, refund) => {
					const grants = await tokenGrants(child, record);

					if (!grants) {
						events.record('login', 'denied', 'password');

						return { status: 'membership-required' } as const;
					}

					const issued = await createApiToken(child, record, {
						name: credentials.tokenName,
						abilities: grantTokenAbilities(credentials.abilities, grants),
					});

					await deferAuthEffect(child, refund);
					recordSuccess(child, 'login', 'password');

					return { status: 'issued', ...issued } as const;
				},
				(denial, _record, child, refund) => deniedLogin(denial, child, refund),
			);
		},

		/** Throttle-admitted email and password login that starts a cookie session. */
		async signIn(
			ports: AccountRequestPorts,
			request: Request,
			credentials: LoginCredentials,
		): Promise<
			Refused | PasswordLoginDenial | { readonly status: 'signed-in'; readonly setCookie: string }
		> {
			return passwordLogin(
				ports,
				request,
				credentials,
				async (record, child, refund) => {
					const setCookie = await startSession(child, request, record);

					await deferAuthEffect(child, refund);
					recordSuccess(child, 'login', 'password');

					return { status: 'signed-in', setCookie } as const;
				},
				(denial, _record, child, refund) => deniedLogin(denial, child, refund),
			);
		},

		/**
		 * Browser login: redirects to the intended page, or to the MFA challenge with the signed
		 * pending proof when the account has MFA.
		 */
		async signInBrowser(
			ports: AccountRequestPorts,
			request: Request,
			credentials: LoginCredentials,
		): Promise<
			| Refused
			| { readonly status: 'denied' }
			| { readonly status: 'challenge'; readonly response: Response }
			| { readonly status: 'signed-in'; readonly response: Response }
		> {
			return passwordLogin(
				ports,
				request,
				credentials,
				async (record, child, refund) => {
					const response = await signInBrowserSession(request, child, record);

					await deferAuthEffect(child, refund);
					recordSuccess(child, 'login', 'password');

					return { status: 'signed-in', response } as const;
				},
				async (denial, record, child, refund) => {
					if (context.pendingMfa && record && denial.error === 'mfa_required') {
						const response = redirectTo('/login/mfa');

						response.headers.append(
							'set-cookie',
							context.pendingMfa.setCookie(record.id, record.auth_version),
						);
						events.record('login', 'challenge', 'password');
						await deferAuthEffect(child, refund);

						return { status: 'challenge', response } as const;
					}

					events.record('login', 'denied', 'password');

					return { status: 'denied' } as const;
				},
			);
		},

		/** Whether the request carries a pending MFA proof for the account's current epoch. */
		async hasPendingMfa(ports: AccountRequestPorts, request: Request): Promise<boolean> {
			const pending = pendingMfa().read(request);

			const record = pending
				? await accounts
						.directory(ports)
						.findByIdOrThrow(pending.userId)
						.catch(() => null)
				: null;

			return Boolean(record?.is_active && record.auth_version === pending?.authVersion);
		},

		/** The second step of a browser login with MFA. */
		async completeMfaChallenge(
			ports: AccountRequestPorts,
			request: Request,
			code: string,
		): Promise<
			| Refused
			| { readonly status: 'restart'; readonly response: Response }
			| { readonly status: 'invalid-code' }
			| { readonly status: 'signed-in'; readonly response: Response }
		> {
			const proofs = pendingMfa();

			const pending = proofs.read(request);

			if (!pending) {
				events.record('login', 'denied', 'mfa');

				return { status: 'restart', response: redirectTo('/login') };
			}

			return withAccount(ports, pending.userId, async (record, child) => {
				if (!record?.is_active || record.auth_version !== pending.authVersion) {
					events.record('login', 'denied', 'mfa');

					const response = redirectTo('/login');

					response.headers.append('set-cookie', proofs.clearCookie());

					return { status: 'restart', response } as const;
				}

				const { refused, refund } = await reserveCredential(request, record.email);

				if (refused) {
					recordAuthRefusal(refused, 'mfa');

					return { status: 'refused', response: refused } as const;
				}

				const result = checkSecondFactor(record, code.trim());

				if (!result.ok) {
					events.record('login', 'denied', 'mfa');

					return { status: 'invalid-code' } as const;
				}

				await persistTotp(child, pending.userId, record.mfa_secret, result.consumedTotpStep);
				await persistRecovery(
					child,
					pending.userId,
					record.mfa_recovery_codes,
					result.consumedRecoveryHash,
				);
				const response = await signInBrowserSession(request, child, record);

				response.headers.append('set-cookie', proofs.clearCookie());
				await deferAuthEffect(child, refund);
				recordSuccess(child, 'login', 'mfa');

				return { status: 'signed-in', response } as const;
			});
		},

		/**
		 * Signs in the account an identity provider vouched for: provisions it when registration
		 * is open and takes over an unverified one, whose earlier credentials all stop working.
		 */
		async completeSsoLogin(
			ports: AccountRequestPorts,
			request: Request,
			profile: {
				readonly email: string;
				readonly name: string;
				readonly providerScope?: string;
				readonly providerUserId?: string;
			},
			mechanism: 'saml' | 'github' | 'oidc',
		): Promise<SsoLoginOutcome> {
			if (mechanism !== 'github') {
				return completeEnterpriseLogin(ports, request, profile, mechanism);
			}

			// GitHub's verified primary address is used by the GitHub social login flow.
			const email = profile.email.trim().toLowerCase();

			let found = await accounts.directory(ports).findByEmail(email);

			if (!found) {
				if (!config.registrationEnabled) {
					events.record('login', 'denied', mechanism);

					return { status: 'not-provisioned' };
				}

				const hashed = await hashPassword(randomBytes(18).toString('hex'));

				try {
					await runAuthWrite(ports, accounts.emailIdentifier(email), async (child) => {
						await child.database.model(User).create({
							name: profile.name,
							...accounts.emailColumns(email),
							password: hashed,
							is_admin: false,
							email_verified_at: authTimestamp(child),
							...(tenantColumn ? { tenant_id: establishedTenantId(child) } : {}),
						});
					});
				} catch (error) {
					// Only a verified uniqueness race is neutral; transaction failures propagate.
					if (!isUniqueConstraintError(error)) {
						throw error;
					}
				}

				found = await accounts.directory(ports).findByEmail(email);
			}

			if (!found) {
				events.record('login', 'unavailable', mechanism);

				return { status: 'unavailable' };
			}

			return withAccount(ports, found.id, async (locked, child) => {
				if (!locked?.is_active || locked.email !== email) {
					events.record('login', 'denied', mechanism);

					return { status: 'denied' } as const;
				}

				let record = locked;

				if (!record.email_verified_at) {
					// Nobody proved this address before: whoever registered it may not own it. The IdP
					// now has, so the IdP user takes the account over and every credential the earlier
					// party could hold stops working.
					record = await claimUnverifiedAccount(child, record);
					recordAuthEventAfterCommit(child.database, events, 'account-claim', 'success', mechanism);
				}

				return finishSsoLogin(child, request, record, mechanism);
			});
		},

		/**
		 * Registration. The response never reveals whether the email was taken; with a
		 * `verificationLink`, the new account gets its verification mail after commit.
		 */
		async register(
			ports: AccountRequestPorts,
			input: { readonly name: string; readonly email: string; readonly password: string },
			options: { readonly verificationLink?: string } = {},
		): Promise<{ readonly status: 'disabled' } | { readonly status: 'accepted' }> {
			if (!config.registrationEnabled) {
				return { status: 'disabled' };
			}

			const { email, name } = input;

			const existing = await accounts.directory(ports).findByEmail(email);

			const hashed = await hashPassword(input.password);

			if (existing) {
				return { status: 'accepted' };
			}

			const verificationLink = options.verificationLink;

			const message = await registerAccount(ports, email, {
				write: (selected, identifier, work) =>
					runAuthWrite(selected, accounts.emailIdentifier(identifier), work),
				transaction: runAuthTransaction,
				create: async (child) => {
					const created = await child.database.model(User).create({
						name,
						password: hashed,
						...accounts.emailColumns(email),
						is_admin: false,
						...(tenantColumn ? { tenant_id: establishedTenantId(child) } : {}),
					});

					return verificationLink === undefined
						? undefined
						: prepareSignedAuthMail(
								child,
								email,
								'Verify your email',
								verificationLink,
								AUTH_ONE_TIME_PURPOSES.emailVerify,
								Number(created.get('id')),
								{ id: String(created.get('id')) },
							);
				},
				isUniqueViolation: isUniqueConstraintError,
				accountExists: async (selected, address) =>
					Boolean(await accounts.directory(selected).findByEmail(address)),
			});

			// Mail follows the outermost commit, including request RLS.
			if (message) {
				await deferAuthEffect(ports, () => context.mail.send(message));
			}

			return { status: 'accepted' };
		},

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
		): Promise<Refused | { readonly status: 'invalid' } | { readonly status: 'reset' }> {
			const refused = await context.credentialAdmission(
				request,
				input.email,
				undefined,
				'recovery-complete',
			);

			if (refused) {
				return { status: 'refused', response: refused };
			}

			const { password } = input;

			if (!input.email || typeof password !== 'string' || password.length < 8) {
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
						runAuthWrite(selected, userId, async (child) => {
							const user = await child.database
								.model(User)
								.where({ id: userId })
								.lockForUpdate()
								.findOrFail(userId);

							if (passkeys) {
								await forgetPasskeys(child.database, userId);
							}

							await user.update({ password: hashed });
							await revokeUserSessions(child.database, userId);
						}),
				},
			);

			if (completed) {
				recordSuccess(ports, 'password-reset', 'signed-link');
			} else {
				events.record('password-reset', 'denied', 'signed-link');
			}

			return completed ? { status: 'reset' } : { status: 'invalid' };
		},

		/** Completes a signed email verification link. */
		async verifyEmail(
			ports: AccountRequestPorts,
			request: Request,
		): Promise<{ readonly status: 'verified' } | { readonly status: 'invalid' }> {
			const completed = await completeAccountToken(
				ports,
				request,
				AUTH_ONE_TIME_PURPOSES.emailVerify,
				{
					transaction: runAuthTransaction,
					consume: (selected, link, purpose) => consumeSignedAuthToken(selected, link, purpose),
					update: (selected, userId) =>
						runAuthWrite(selected, userId, async (child) => {
							const user = await child.database.model(User).findOrFail(userId);

							await user.update({ email_verified_at: authTimestamp(child) });
						}),
				},
			);

			if (completed) {
				recordSuccess(ports, 'email-verification', 'signed-link');
			} else {
				events.record('email-verification', 'denied', 'signed-link');
			}

			return completed ? { status: 'verified' } : { status: 'invalid' };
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
				lock: (id, work) => withAccount(ports, id, work),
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

					await deferAuthEffect(child, () => context.mail.send(message));
				},
			});

			return refused ? { status: 'refused', response: refused } : { status: 'accepted' };
		},

		/** A fresh TOTP secret and its otpauth URL for the signed-in account. */
		async beginMfaEnrollment(ports: AccountRequestPorts, user: AccountPrincipal | null) {
			const secret = generateTotpSecret();

			const record = user ? await accounts.directory(ports).findByIdOrThrow(Number(user.id)) : null;

			return {
				secret,
				otpauth: buildOtpauthUrl({
					secret,
					account: record?.email ?? 'user',
					issuer: config.appName,
				}),
			};
		},

		/**
		 * Confirms a TOTP code for `secret` and stores it with new recovery codes, ending the
		 * account's other sessions. Without the session guard, the password proves the request.
		 */
		async enrollMfa(
			ports: AccountRequestPorts,
			request: Request,
			user: AccountPrincipal,
			input: { readonly secret: string; readonly code: string; readonly password?: string },
		): Promise<
			| Refused
			| { readonly status: 'unconfirmed' }
			| { readonly status: 'invalid-code'; readonly otpauth: string }
			| {
					readonly status: 'enrolled';
					readonly otpauth: string;
					readonly recoveryCodes: readonly string[];
			  }
		> {
			const secret = input.secret.trim();

			const record = await accounts.directory(ports).findByIdOrThrow(Number(user.id));

			const { refused, refund } = await reserveCredential(request, record.email);

			if (refused) {
				return { status: 'refused', response: refused };
			}

			if (
				!context.session &&
				(user.tokenId === undefined ||
					!record.password ||
					!(await verifyPassword(input.password ?? '', record.password)))
			) {
				return { status: 'unconfirmed' };
			}

			const step =
				secret && isValidTotpEnrollmentSecret(secret)
					? findTotpStep(secret, input.code.trim())
					: null;

			const otpauth = buildOtpauthUrl({
				secret,
				account: record.email ?? 'user',
				issuer: config.appName,
			});

			if (step === null) {
				return { status: 'invalid-code', otpauth };
			}

			const recoveryCodes = generateRecoveryCodes();

			const stored = context.mfaSecrets.protectMfaSecret(secret);

			const id = Number(user.id);

			const previous = await runAuthWrite(ports, id, (child) =>
				child.database.model(User).find(id),
			);

			if (
				!previous ||
				previous.get('auth_version') !== user.authVersion ||
				previous.get('is_active') !== true
			) {
				throw new ConflictError('MFA configuration changed. Reload and confirm again.');
			}

			await runAuthTransaction(ports, async (transaction) => {
				await runAuthWrite(transaction, id, async (child) => {
					// Trusted, pre-protected security fields: atomically replace only the state we read.
					const changed = await child.database
						.model(User)
						.repository()
						.updateWhere(
							{
								mfa_secret: stored,
								mfa_last_totp_step: String(step),
								mfa_enabled: true,
								mfa_recovery_codes: JSON.stringify(
									recoveryCodes.map((item) => hashRecoveryCode(item, pepper)),
								),
							},
							{
								where: {
									id,
									is_active: previous.get('is_active'),
									auth_version: previous.get('auth_version'),
									mfa_enabled: previous.get('mfa_enabled'),
									mfa_secret: previous.get('mfa_secret'),
									mfa_recovery_codes: previous.get('mfa_recovery_codes'),
									session_valid_after: previous.get('session_valid_after'),
								},
							},
						);

					if (changed !== 1) {
						throw new ConflictError('MFA configuration changed. Reload and confirm again.');
					}
				});
				await runAuthWrite(transaction, id, async (child) => {
					await revokeUserSessions(child.database, id);
				});
			});

			recordSuccess(ports, 'mfa-enrollment', 'mfa');
			await deferAuthEffect(ports, refund);

			return { status: 'enrolled', otpauth, recoveryCodes };
		},

		/**
		 * Confirms the signed-in account's password for sensitive actions: the returned cookie is
		 * bound to the account's current epoch.
		 */
		async confirmPassword(
			ports: AccountRequestPorts,
			request: Request,
			user: AccountPrincipal,
			password: string,
		): Promise<
			| Refused
			| { readonly status: 'changed' }
			| { readonly status: 'incorrect' }
			| { readonly status: 'confirmed'; readonly setCookie: string }
		> {
			return withAccount(ports, Number(user.id), async (record, child) => {
				if (!record?.is_active || record.auth_version !== user.authVersion) {
					return { status: 'changed' } as const;
				}

				const { refused, refund } = await reserveCredential(request, record.email);

				if (refused) {
					return { status: 'refused', response: refused } as const;
				}

				if (!record.password || !(await verifyPassword(password, record.password))) {
					return { status: 'incorrect' } as const;
				}

				await deferAuthEffect(child, refund);

				return {
					status: 'confirmed',
					setCookie: createPasswordConfirmCookie(
						Number(user.id),
						record.auth_version,
						config.passwordConfirmation,
						request,
					),
				} as const;
			});
		},

		/**
		 * Lists, and optionally revokes, the signed-in account's devices and personal tokens after
		 * a fresh password proof.
		 */
		async manageCredentials(
			ports: AccountRequestPorts,
			request: Request,
			user: AccountPrincipal,
			command: {
				readonly password: string;
				readonly device?: string;
				readonly tokenId?: number;
			},
		): Promise<
			| Refused
			| { readonly status: 'unconfirmed' }
			| {
					readonly status: 'managed';
					readonly devices?: readonly Record<string, unknown>[];
					readonly tokens?: readonly {
						token: string;
						name: unknown;
						lastUsedAt: unknown;
						expiresAt: unknown;
					}[];
			  }
		> {
			const userId = Number(user.id);

			const { email } = await accounts.directory(ports).findByIdOrThrow(userId);

			const { refused, refund } = await reserveCredential(request, email ?? null);

			if (refused) {
				return { status: 'refused', response: refused };
			}

			return withPasswordAccount(
				ports,
				email ?? '',
				command.password,
				async (account, child, verified) => {
					if (
						!account?.is_active ||
						account.id !== userId ||
						account.auth_version !== user.authVersion ||
						!verified?.(account.password)
					) {
						return { status: 'unconfirmed' } as const;
					}

					await deferAuthEffect(child, refund);

					let devices: readonly Record<string, unknown>[] | undefined;

					if (context.session) {
						const store = context.session(child).store;

						if (command.device) {
							await store.revokeDevice(userId, command.device);
						}

						devices = (await store.devices(userId, request)).map((item) => ({
							...item,
							device: `device:${item.device}`,
						}));
					}

					if (!ApiToken) {
						return { status: 'managed', devices } as const;
					}

					const tokens = child.database.model(ApiToken);

					const scope = {
						user_id: userId,
						...(context.tokenTenant ? { tenant_id: child.established.tenant.id } : {}),
					};

					if (command.tokenId) {
						await tokens.repository().deleteWhere({ where: { ...scope, id: command.tokenId } });
					}

					const personal = await tokens.where(scope).get();

					return {
						status: 'managed',
						devices,
						tokens: personal.map((item) => ({
							token: `token:${item.get('id')}`,
							name: item.get('name'),
							lastUsedAt: item.get('last_used_at'),
							expiresAt: item.get('expires_at'),
						})),
					} as const;
				},
			);
		},

		/** Revokes the request's bearer token, if it used one. */
		async revokeBearerToken(ports: AccountRequestPorts, user: AccountPrincipal | null) {
			if (!ApiToken || user?.tokenId === undefined) {
				return;
			}

			const tokenId = user.tokenId;

			const userId = Number(user.id);

			await runAuthWrite(ports, userId, async (child) => {
				await child.database
					.model(ApiToken)
					.repository()
					.deleteWhere({ where: { id: tokenId, user_id: userId } });
			});
		},

		/** Ends the request's cookie session; returns the cookie that clears it. */
		async signOut(ports: AccountRequestPorts, request: Request): Promise<string> {
			const { setCookie } = await session(ports).signOut(request);

			return setCookie;
		},

		/** Ends the request's cookie session and redirects the browser. */
		signOutBrowser(ports: AccountRequestPorts, request: Request, location: string) {
			return session(ports).signOutRedirect(request, location);
		},

		// Building blocks for application credential flows such as passkeys.
		withAccount,
		withPasswordAccount,
		authenticatePassword,
		checkSecondFactor,
		persistSecondFactor,
		tokenGrants,
		createApiToken,
		startSession,
		recordSuccess: (
			ports: AccountRequestPorts,
			action: Parameters<AuthEvents['record']>[0],
			mechanism: Mechanism,
		) => recordSuccess(ports, action, mechanism),
	};

	return Object.freeze(flows);
}

export type AccountFlows = ReturnType<typeof createAccountFlows>;
