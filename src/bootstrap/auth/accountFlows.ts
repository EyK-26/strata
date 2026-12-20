import { randomBytes } from 'node:crypto';

import { type AuthUser, runWithAuthContext } from '@getstrata/core/auth/authContext';
import {
	clearIntendedUrlCookie,
	type IntendedUrlCookieOptions,
	isStashableIntendedPath,
	readIntendedUrl,
} from '@getstrata/core/auth/intendedUrlCookie';
import {
	AUTH_ONE_TIME_PURPOSES,
	consumeOneTimeToken,
	generateOneTimeToken,
	hashOneTimeToken,
	revokeUserSessions,
} from '@getstrata/core/auth/oneTimeToken';
import { hashPassword, verifyAccountPassword, verifyPassword } from '@getstrata/core/auth/password';
import {
	createPasswordConfirmCookie,
	hasFreshPasswordConfirmation,
} from '@getstrata/core/auth/passwordConfirmCookie';
import {
	completePasswordLogin,
	parseRecoveryHashes,
	persistAcceptedTotpStep,
	persistConsumedRecoveryHash,
} from '@getstrata/core/auth/passwordLogin';
import { hashApiToken, readApiToken } from '@getstrata/core/auth/tokenHash';
import type { SelectedSession } from '@getstrata/core/contracts/persistence';
import type { MfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import { isUniqueConstraintError } from '@getstrata/core/database/errors';
import { ConflictError, ValidationError } from '@getstrata/core/errors/http';
import { createCsrfTokenCookie, type CsrfTokenOptions } from '@getstrata/core/http/csrfToken';
import { currentRequestMeta, runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { privateJsonResponse } from '@getstrata/core/http/response';
import { sanitizeInternalPath } from '@getstrata/core/http/safeInternalPath';
import {
	absoluteTemporarySignedUrl,
	hasValidSignature,
	temporarySignedUrl,
} from '@getstrata/core/http/signedUrl';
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
import { emailRule, required, stringRule, validateObject } from '@getstrata/core/validation/rules';

import { acceptWorkspaceInvite, type createWorkspacePolicy } from '../membershipService';
import type { BusinessRequestPorts } from '../persistenceContracts';
import type { CookieSessionAuthManager, SessionCreateMeta } from '../web/session';

import type { AccountDirectoryDefinition, AccountRecord, AccountStore } from './accountDirectory';
import {
	authenticatePasswordAccount,
	completeAccountToken,
	deliverPasswordResetMail,
	grantTokenAbilities,
	PASSWORD_MAX_LENGTH,
	PASSWORD_MIN_LENGTH,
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
	setCookie(userId: number, authVersion: number, scope?: string): string;
	clearCookie(): string;
	read(request: Request): { userId: number; authVersion: number; scope?: string } | null;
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
	readonly csrf?: CsrfTokenOptions;
	readonly tokenTenant: boolean;
	readonly workspace?: ReturnType<typeof createWorkspacePolicy>;
	readonly session?: (ports: AccountRequestPorts) => CookieSessionAuthManager;
	readonly pendingMfa?: PendingMfaProof;
	readonly oidcLogout?: (
		request: Request,
		workspaceId: number,
	) => Promise<string | undefined> | undefined;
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

type EnterpriseLoginProof = { readonly scope: string; readonly maxAgeSeconds: number };

/** Verifies the password prepared before the lock; absent when no password was given. */
type Verification = ((currentHash: string | null | undefined) => boolean) | undefined;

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
		record: Pick<AccountRecord, 'id'>,
		token: {
			readonly name: string;
			readonly abilities: readonly string[];
			readonly expiresInDays?: number;
		},
	) {
		const expiryDays = config.tokenExpiryDays;

		if (!ApiToken || expiryDays === null) {
			throw new TypeError('API tokens require the token guard and its token model.');
		}

		const plain = `strp_${randomBytes(24).toString('hex')}`;

		const days = token.expiresInDays ?? expiryDays;

		if (!Number.isSafeInteger(days) || days < 1 || days > expiryDays) {
			throw new ValidationError('The token expiry exceeds the application limit.');
		}

		const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

		await runAuthWrite(ports, record.id, async (child) => {
			await child.database.model(ApiToken).create({
				user_id: record.id,
				...(context.tokenTenant
					? { tenant_id: token.abilities.length ? establishedTenantId(child) : null }
					: {}),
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
	async function startSession(
		ports: AccountRequestPorts,
		request: Request,
		record: AccountRecord,
		scope?: SessionCreateMeta['scope'],
	) {
		const { setCookie } = await session(ports).signIn(sessionUser(record), { request, scope });

		return setCookie;
	}

	function requestedLoginDestination(request: Request): string | null {
		const url = new URL(request.url);

		if (url.pathname !== '/login' && url.pathname !== '/login/mfa') {
			return null;
		}

		const path = sanitizeInternalPath(url.searchParams.get('redirect') ?? '', '');

		return path && isStashableIntendedPath(path) ? path : null;
	}

	function rotateBrowserCsrf(response: Response): Response;
	function rotateBrowserCsrf(render: () => Promise<Response>): Promise<Response>;
	function rotateBrowserCsrf(output: Response | (() => Promise<Response>)) {
		if (!context.csrf) {
			throw new TypeError('Session workflows require CSRF configuration.');
		}

		const { token, cookie } = createCsrfTokenCookie(context.csrf);

		const attach = (response: Response) => {
			response.headers.append('set-cookie', cookie);

			return response;
		};

		if (typeof output === 'function') {
			// Forms rendered in the rotating response must submit the token from its new cookie.
			const meta = { ...currentRequestMeta(), csrfToken: token, resolveCsrfToken: () => token };

			return Promise.resolve(runWithRequestMeta(meta, output)).then(attach);
		}

		return attach(output);
	}

	async function signInBrowserSession(
		request: Request,
		ports: AccountRequestPorts,
		record: AccountRecord,
		confirm = false,
		proof?: EnterpriseLoginProof,
	) {
		const location =
			requestedLoginDestination(request) ?? readIntendedUrl(request, context.intendedUrl) ?? '/';

		const signed = await session(ports).signInRedirect(sessionUser(record), location, 302, {
			request,
			scope: proof && { value: proof.scope, expiresAt: Date.now() + proof.maxAgeSeconds * 1000 },
		});

		if (confirm) {
			const cookie = signed.headers.getSetCookie()[0]?.split(';')[0] ?? '';

			const next = new Request(request.url, { headers: { cookie } });

			const confirmation = runWithAuthContext(null, 'session', () =>
				createPasswordConfirmCookie(
					record.id,
					record.auth_version,
					config.passwordConfirmation,
					next,
				),
			);

			signed.headers.append('set-cookie', confirmation);
		}

		signed.headers.append('set-cookie', clearIntendedUrlCookie(context.intendedUrl));

		return rotateBrowserCsrf(signed);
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

		return runAuthWrite(ports, hashOneTimeToken(token, pepper), async (selected) => {
			const candidate = await selected.database
				.model(OneTimeToken)
				.where({ purpose, token_hash: hashOneTimeToken(token, pepper) })
				.first();

			if (!candidate) {
				return null;
			}

			return withAccount(selected, Number(candidate.get('user_id')), async (account, child) => {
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
		if (config.enterpriseSsoRequired(ports.established.tenant.id)) {
			events.record('login', 'denied', 'password');

			return {
				status: 'refused',
				response: privateJsonResponse(
					{ error: 'Enterprise sign-in is required.' },
					{ status: 403 },
				),
			};
		}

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

	/** Confirm a current password and hold the credential epoch through a sensitive mutation. */
	async function confirmCurrentAccount<T>(
		ports: AccountRequestPorts,
		request: Request,
		user: AccountPrincipal,
		password: string,
		work: (record: AccountRecord, selected: AccountRequestPorts) => Promise<T>,
	): Promise<T | Refused | { readonly status: 'unconfirmed' }> {
		return withAccount(ports, Number(user.id), async (record, child) => {
			if (!record?.is_active || record.auth_version !== user.authVersion) {
				throw new ConflictError('Account changed. Sign in again.');
			}

			const { refused, refund } = await reserveCredential(request, record.email);

			if (refused) {
				return { status: 'refused', response: refused };
			}

			if (!(await verifyAccountPassword(password, record.password))) {
				return { status: 'unconfirmed' };
			}

			const result = await work(record, child);

			await deferAuthEffect(child, refund);

			return result;
		});
	}

	async function finishSsoLogin(
		ports: AccountRequestPorts,
		request: Request,
		record: AccountRecord,
		mechanism: EnterpriseMechanism | 'github',
		proof?: EnterpriseLoginProof,
	): Promise<SsoLoginOutcome> {
		if (context.pendingMfa && record.mfa_enabled) {
			const response = redirectTo('/login/mfa');

			response.headers.append(
				'set-cookie',
				context.pendingMfa.setCookie(record.id, record.auth_version, proof?.scope),
			);
			events.record('login', 'challenge', mechanism);

			return { status: 'challenge', response };
		}

		const response = await signInBrowserSession(request, ports, record, !record.password, proof);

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

		const connection = config.enterpriseConnection(request, workspaceId, mechanism);

		if (
			!connection ||
			profile.providerScope !== connection.identityScope ||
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

			return finishSsoLogin(child, request, record, mechanism, {
				scope: connection.sessionScope,
				maxAgeSeconds: connection.sessionMaxAgeSeconds,
			});
		});
	}

	function pendingEnterpriseSession(
		ports: AccountRequestPorts,
		request: Request,
		scope: string | undefined,
	) {
		return scope
			? config.enterpriseSession(request, ports.established.tenant.id, scope)
			: undefined;
	}

	function admitPendingMfa(
		ports: AccountRequestPorts,
		scope: string | undefined,
		enterprise: unknown,
	) {
		return scope ? Boolean(enterprise) : !config.enterpriseSsoRequired(ports.established.tenant.id);
	}

	const flows = {
		/** Throttle-admitted email and password login that issues an API token. */
		async issueToken(
			ports: AccountRequestPorts,
			request: Request,
			credentials: LoginCredentials & {
				readonly tokenName: string;
				readonly expiresInDays?: number;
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

					if (!grants && credentials.abilities.length) {
						events.record('login', 'denied', 'password');

						return { status: 'membership-required' } as const;
					}

					const issued = await createApiToken(child, record, {
						name: credentials.tokenName,
						expiresInDays: credentials.expiresInDays,
						abilities: grantTokenAbilities(credentials.abilities, grants ?? []),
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
						const destination = requestedLoginDestination(request);

						const response = redirectTo(
							destination ? `/login/mfa?redirect=${encodeURIComponent(destination)}` : '/login/mfa',
						);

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

			if (
				!admitPendingMfa(
					ports,
					pending?.scope,
					pendingEnterpriseSession(ports, request, pending?.scope),
				)
			) {
				return false;
			}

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

			const enterprise = pendingEnterpriseSession(ports, request, pending?.scope);

			if (!pending || !admitPendingMfa(ports, pending.scope, enterprise)) {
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
				const response = await signInBrowserSession(
					request,
					child,
					record,
					!record.password,
					enterprise && {
						scope: enterprise.connection.sessionScope,
						maxAgeSeconds: enterprise.connection.sessionMaxAgeSeconds,
					},
				);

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

			if (config.enterpriseSsoRequired(ports.established.tenant.id)) {
				events.record('login', 'denied', 'github');

				return { status: 'denied' };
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
						await child.database.model(User).create(
							{ name: profile.name },
							{
								...accounts.emailColumns(email),
								password: hashed,
								is_admin: false,
								email_verified_at: authTimestamp(child),
								...(tenantColumn ? { tenant_id: establishedTenantId(child) } : {}),
							},
						);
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
					runAuthWrite(selected, accounts.emailIdentifier(identifier), work),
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
							: await prepareSignedAuthMail(
									child,
									email,
									'Verify your email',
									verificationLink,
									AUTH_ONE_TIME_PURPOSES.emailVerify,
									id,
									{ id: String(id) },
								);

					const issued = options.token
						? await createApiToken(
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
				await deferAuthEffect(ports, () => context.mail.send(message));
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
			if (
				input.newPassword.length < 8 ||
				new TextEncoder().encode(input.newPassword).length > 256
			) {
				throw new ValidationError(
					'The new password must have at least 8 characters and at most 256 bytes.',
				);
			}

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
						.model(OneTimeToken)
						.repository()
						.deleteWhere({
							where: { purpose: AUTH_ONE_TIME_PURPOSES.passwordReset, user_id: record.id },
						});
					await revokeUserSessions(child.database, record.id);
					recordSuccess(child, 'account-password-change', 'password');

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
							.model(OneTimeToken)
							.repository()
							.deleteWhere({
								where: { user_id: record.id },
							});
						await revokeUserSessions(child.database, record.id);

						if (input.verificationLink) {
							const message = await prepareSignedAuthMail(
								child,
								newEmail,
								'Verify your email',
								input.verificationLink,
								AUTH_ONE_TIME_PURPOSES.emailVerify,
								record.id,
								{ id: String(record.id) },
							);

							await deferAuthEffect(child, () => context.mail.send(message));
						}

						recordSuccess(child, 'account-email-change', 'password');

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

		/** A verified account can accept its invitation on the workspace's selected host. */
		async acceptWorkspaceInvitation(ports: AccountRequestPorts, user: AccountPrincipal) {
			if (!context.workspace) {
				throw new TypeError('Membership invitations require a workspace application.');
			}

			return withAccount(ports, Number(user.id), (record, child) => {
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

			if (
				typeof password !== 'string' ||
				password.length < PASSWORD_MIN_LENGTH ||
				password.length > PASSWORD_MAX_LENGTH
			) {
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
						runAuthWrite(selected, userId, async (child) => {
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
						runAuthWrite(selected, userId, async (child) => {
							const user = await child.database.model(User).findOrFail(userId);

							await user.set('email_verified_at', authTimestamp(child)).save();
						}),
				},
			);

			if (verifiedUserId === null) {
				events.record('email-verification', 'denied', 'signed-link');

				return { status: 'invalid' };
			}

			recordSuccess(ports, 'email-verification', 'signed-link');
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

		/** A short-lived setup proposal, or a status summary of the existing factor. */
		async beginMfaEnrollment(ports: AccountRequestPorts, user: AccountPrincipal | null) {
			const record = user ? await accounts.directory(ports).findByIdOrThrow(Number(user.id)) : null;

			if (record?.mfa_enabled) {
				return {
					mfaEnabled: true,
					recoveryCodesRemaining: parseRecoveryHashes(record.mfa_recovery_codes).length,
					secret: '',
					otpauth: '',
					proof: '',
				};
			}

			const secret = generateTotpSecret();

			return {
				mfaEnabled: false,
				recoveryCodesRemaining: 0,
				secret,
				otpauth: buildOtpauthUrl({
					secret,
					account: record?.email ?? 'user',
					issuer: config.appName,
				}),
				proof: record
					? temporarySignedUrl(
							'/mfa-enrollment',
							600,
							{
								id: record.id,
								version: record.auth_version,
								proposal: hashOneTimeToken(secret, pepper),
							},
							config.signatureSecret,
						)
					: '',
			};
		},

		/** Enroll the proposed TOTP factor once and replace the current credential. */
		async enrollMfa(
			ports: AccountRequestPorts,
			request: Request,
			user: AccountPrincipal,
			input: {
				readonly secret: string;
				readonly code: string;
				readonly proof?: string;
				readonly password?: string;
			},
		): Promise<
			| Refused
			| { readonly status: 'unconfirmed' | 'already-enrolled' }
			| { readonly status: 'invalid-code'; readonly otpauth: string }
			| {
					readonly status: 'enrolled';
					readonly otpauth: string;
					readonly recoveryCodes: readonly string[];
					readonly setCookie?: string;
					readonly token?: string;
					readonly expiresAt?: Date;
			  }
		> {
			const id = Number(user.id);

			return withAccount(ports, id, async (record, child) => {
				if (!record?.is_active || record.auth_version !== user.authVersion) {
					throw new ConflictError('MFA configuration changed. Reload and confirm again.');
				}

				const { refused, refund } = await reserveCredential(request, record.email);

				if (refused) {
					return { status: 'refused', response: refused };
				}

				if (
					context.session
						? !hasFreshPasswordConfirmation(
								request,
								id,
								record.auth_version,
								config.passwordConfirmation,
							)
						: user.tokenId === undefined ||
							!(await verifyAccountPassword(input.password ?? '', record.password))
				) {
					return { status: 'unconfirmed' };
				}

				if (record.mfa_enabled) {
					return { status: 'already-enrolled' };
				}

				const secret = input.secret.trim();

				const otpauth = buildOtpauthUrl({
					secret,
					account: record.email ?? 'user',
					issuer: config.appName,
				});

				const proof =
					typeof input.proof === 'string' &&
					input.proof.startsWith('/mfa-enrollment?') &&
					input.proof.length < 512
						? new URL(input.proof, config.appUrl)
						: null;

				if (
					!proof ||
					proof.searchParams.get('id') !== String(id) ||
					proof.searchParams.get('version') !== String(record.auth_version) ||
					proof.searchParams.get('proposal') !== hashOneTimeToken(secret, pepper) ||
					!hasValidSignature(proof, config.signatureSecret)
				) {
					return { status: 'invalid-code', otpauth: '' };
				}

				const step = isValidTotpEnrollmentSecret(secret)
					? findTotpStep(secret, input.code.trim())
					: null;

				if (step === null) {
					return { status: 'invalid-code', otpauth };
				}

				const recoveryCodes = generateRecoveryCodes();

				const changed = await child.database
					.model(User)
					.repository()
					.updateWhere(
						{
							mfa_secret: context.mfaSecrets.protectMfaSecret(secret),
							mfa_last_totp_step: String(step),
							mfa_enabled: true,
							mfa_recovery_codes: JSON.stringify(
								recoveryCodes.map((item) => hashRecoveryCode(item, pepper)),
							),
						},
						{
							where: { id, is_active: true, auth_version: record.auth_version, mfa_enabled: false },
						},
					);

				if (changed !== 1) {
					throw new ConflictError('MFA configuration changed. Reload and confirm again.');
				}

				const activeScope = context.session?.(child).store.sessionScopeFromRequest(request);

				await revokeUserSessions(child.database, id);

				const next = { ...record, auth_version: record.auth_version + 1, mfa_enabled: true };

				const replacement = context.session
					? { setCookie: await startSession(child, request, next, activeScope) }
					: await createApiToken(child, next, { name: 'MFA enrollment', abilities: [] });

				recordSuccess(child, 'mfa-enrollment', 'mfa');
				await deferAuthEffect(child, refund);

				return { status: 'enrolled', otpauth, recoveryCodes, ...replacement };
			});
		},

		/** Manage an enrolled factor using both account confirmation and an unused second factor. */
		async manageMfa(
			ports: AccountRequestPorts,
			request: Request,
			user: AccountPrincipal,
			input: {
				readonly action: 'disable' | 'regenerate';
				readonly code: string;
				readonly password?: string;
			},
		) {
			const id = Number(user.id);

			return withAccount(ports, id, async (record, child) => {
				if (!record?.is_active || record.auth_version !== user.authVersion) {
					throw new ConflictError('MFA configuration changed. Reload and confirm again.');
				}

				const { refused, refund } = await reserveCredential(request, record.email);

				if (refused) {
					return { status: 'refused', response: refused } as const;
				}

				const confirmed = context.session
					? hasFreshPasswordConfirmation(
							request,
							id,
							record.auth_version,
							config.passwordConfirmation,
						)
					: user.tokenId !== undefined &&
						(await verifyAccountPassword(input.password ?? '', record.password));

				if (!confirmed || !record.mfa_enabled) {
					return { status: 'unconfirmed' } as const;
				}

				const account = await child.database.model(User).findOrFail(id);

				const disabling = input.action === 'disable';

				if (disabling && account.get('is_admin') === true) {
					return { status: 'required' } as const;
				}

				const secondFactor = checkSecondFactor(record, input.code);

				if (!secondFactor.ok) {
					return { status: 'invalid-code' } as const;
				}

				await persistSecondFactor(child, record, secondFactor);

				const recoveryCodes = disabling ? [] : generateRecoveryCodes();

				const changed = await child.database.model(User).findOrFail(id);

				await changed
					.set(
						'mfa_recovery_codes',
						disabling
							? null
							: JSON.stringify(recoveryCodes.map((item) => hashRecoveryCode(item, pepper))),
					)
					.save();

				if (disabling) {
					await changed
						.set('mfa_enabled', false)
						.set('mfa_secret', null)
						.set('mfa_last_totp_step', null)
						.save();
				}

				await revokeUserSessions(child.database, id);
				recordSuccess(child, disabling ? 'mfa-disabled' : 'mfa-recovery-regenerated', 'mfa');
				await deferAuthEffect(child, refund);

				return { status: 'changed', recoveryCodes } as const;
			});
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
				readonly password?: string;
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
						abilities: string[];
						workspaceId?: number | null;
					}[];
			  }
		> {
			const userId = Number(user.id);

			const { email } = await accounts.directory(ports).findByIdOrThrow(userId);

			const { refused, refund } = await reserveCredential(request, email ?? null);

			if (refused) {
				return { status: 'refused', response: refused };
			}

			return withAccount(ports, userId, async (account, child) => {
				if (
					!account?.is_active ||
					account.id !== userId ||
					account.auth_version !== user.authVersion ||
					!(
						(context.session &&
							hasFreshPasswordConfirmation(
								request,
								userId,
								user.authVersion,
								config.passwordConfirmation,
							)) ||
						(command.password && (await verifyAccountPassword(command.password, account.password)))
					)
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

				const scope = { user_id: userId };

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
						abilities: readApiToken(item)?.abilities ?? [],
						...(context.tokenTenant ? { workspaceId: item.get('tenant_id') } : {}),
						lastUsedAt: item.get('last_used_at'),
						expiresAt: item.get('expires_at'),
					})),
				} as const;
			});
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
		async signOutBrowser(ports: AccountRequestPorts, request: Request, location: string) {
			const manager = session(ports);

			const tenantId = ports.established.tenant.id;

			const scope = manager.store.sessionScopeFromRequest(request);

			const enterprise = scope && config.enterpriseSession(request, tenantId, scope.value);

			const response = await manager.signOutRedirect(request, location);

			if (
				enterprise &&
				enterprise.mechanism === 'oidc' &&
				enterprise.connection.options.rpInitiatedLogout
			) {
				const url = await context.oidcLogout?.(request, tenantId)?.catch(() => undefined);

				if (url) {
					response.headers.set('location', url);

					return rotateBrowserCsrf(new Response(null, { status: 303, headers: response.headers }));
				}
			}

			return rotateBrowserCsrf(response);
		},

		/** Attach a fresh CSRF cookie to the response completing a cookie session transition. */
		rotateBrowserCsrf,

		// Building blocks for application credential flows such as passkeys.
		withAccount,
		withPasswordAccount,
		authenticatePassword,
		hasFreshConfirmation: (request: Request, user: AccountPrincipal) =>
			context.session !== undefined &&
			hasFreshPasswordConfirmation(
				request,
				Number(user.id),
				user.authVersion,
				config.passwordConfirmation,
			),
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
