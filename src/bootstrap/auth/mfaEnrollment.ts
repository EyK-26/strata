import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { revokeUserSessions } from '@getstrata/core/auth/oneTimeToken';
import { verifyAccountPassword } from '@getstrata/core/auth/password';
import {
	hasFreshPasswordConfirmation,
	usesHeaderConfirmation,
} from '@getstrata/core/auth/passwordConfirmCookie';
import { parseRecoveryHashes } from '@getstrata/core/auth/passwordLogin';
import { sessionBrowserCookieName } from '@getstrata/core/auth/sessionCookie';
import { ConflictError, HttpError } from '@getstrata/core/errors/http';
import { readRequestCookie } from '@getstrata/core/http/cookies';
import { requireSigningKey } from '@getstrata/core/runtime/appKeyPrefix';
import { purposeKey } from '@getstrata/core/security/purposeKey';
import { generateRecoveryCodes, hashRecoveryCode } from '@getstrata/core/security/recoveryCodes';
import { buildOtpauthUrl, encodeBase32, findTotpStep } from '@getstrata/core/security/totp';

import { type createAccountAccess, deferAuthEffect } from './accountAccess';
import type { createAccountCredentials } from './accountCredentials';
import type { AccountDirectoryDefinition } from './accountDirectory';
import type {
	AccountFlowContext,
	AccountPrincipal,
	AccountQueries,
	AccountRequestPorts,
	AccountSettings,
	Refused,
} from './accountFlows';
import { isPasswordProof } from './accountPassword';
import type { createBrowserSessions } from './browserSessions';

const PROPOSAL_SECONDS = 600;

/** `<expiresAt>.<nonce>.<signature>`: rebuilds the proposed secret without containing it. */
const SETUP_TOKEN = /^([0-9]{13})[.]([A-Za-z0-9_-]{22})[.]([A-Za-z0-9_-]{43})$/;

export function createMfaEnrollment(
	context: Pick<AccountFlowContext, 'mfaSecrets' | 'session'> &
		AccountQueries<'directory'> &
		AccountSettings<'appName' | 'passwordConfirmation' | 'signatureSecret' | 'tokenPepper'>,
	{ user: User }: Pick<AccountDirectoryDefinition['models'], 'user'>,
	identity: Pick<
		ReturnType<typeof createAccountAccess>,
		| 'checkSecondFactor'
		| 'persistSecondFactor'
		| 'recordSuccess'
		| 'reserveCredential'
		| 'withAccount'
	>,
	sessions: Pick<ReturnType<typeof createBrowserSessions>, 'startSession'>,
	tokens: Pick<ReturnType<typeof createAccountCredentials>, 'createApiToken' | 'issuesApiTokens'>,
) {
	const { accounts, config } = context;

	const pepper = config.tokenPepper;

	const setupCookie = sessionBrowserCookieName(
		`${config.passwordConfirmation.cookieName}_mfa_setup`,
		config.passwordConfirmation.production === true,
	);

	const proposalKey = () =>
		purposeKey(requireSigningKey(config.signatureSecret, 'MFA enrollment'), 'mfa-enrollment');

	function proposalCookie(value: string, maxAge: number): string {
		const secure = config.passwordConfirmation.production ? '; Secure' : '';

		return `${setupCookie}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
	}

	function sign(purpose: 'secret' | 'token', setup: string): Buffer {
		return createHmac('sha256', proposalKey()).update(`mfa-${purpose}:${setup}`).digest();
	}

	/**
	 * A proposal of this account and credential epoch. The server derives the secret and the
	 * signature from its own key, so a client only returns the token.
	 */
	function proposal(id: number, authVersion: number, expiresAt: number, nonce: string) {
		const setup = `${id}.${authVersion}.${expiresAt}.${nonce}`;

		return {
			secret: encodeBase32(sign('secret', setup).subarray(0, 20)),
			setupToken: `${expiresAt}.${nonce}.${sign('token', setup).toString('base64url')}`,
			seconds: Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000)),
		};
	}

	/** The unexpired proposal a setup token names, when this server issued it for this account. */
	function readProposal(token: string, id: number, authVersion: number) {
		const [, expiresAt, nonce] = SETUP_TOKEN.exec(token) ?? [];

		const now = Date.now();

		const expires = Number(expiresAt);

		if (!nonce || expires <= now || expires > now + PROPOSAL_SECONDS * 1000) {
			return null;
		}

		const issued = proposal(id, authVersion, expires, nonce);

		const given = Buffer.from(token);

		const expected = Buffer.from(issued.setupToken);

		return given.length === expected.length && timingSafeEqual(given, expected) ? issued : null;
	}

	/**
	 * Enrollment revokes every credential, so it must be able to issue the next one. Refused
	 * before a proposal is handed out, an admission slot is taken or a code is spent.
	 */
	function requireReplacementCredential() {
		if (!context.session && !tokens.issuesApiTokens) {
			throw new HttpError(
				409,
				'MFA enrollment needs a browser session or API tokens to replace this credential.',
				undefined,
				'mfa_enrollment_unavailable',
			);
		}
	}

	return {
		/** The header that discards this browser's pending setup. */
		discardMfaProposal(): string {
			return proposalCookie('', 0);
		},

		/**
		 * A short-lived setup proposal, or a status summary of the existing factor. A browser that
		 * returns the setup cookie keeps the same proposal until it expires; a token client keeps
		 * the `setupToken`. The routes that call this require a recent password confirmation.
		 */
		async beginMfaEnrollment(ports: AccountRequestPorts, user: AccountPrincipal, request: Request) {
			const record = await accounts.directory(ports).findByIdOrThrow(Number(user.id));

			if (record.mfa_enabled) {
				return {
					mfaEnabled: true,
					recoveryCodesRemaining: parseRecoveryHashes(record.mfa_recovery_codes).length,
					secret: '',
					otpauth: '',
					setupToken: '',
				};
			}

			requireReplacementCredential();

			const browser = !usesHeaderConfirmation();

			const pending = browser
				? readProposal(
						readRequestCookie(request, setupCookie) ?? '',
						record.id,
						record.auth_version,
					)
				: null;

			const { secret, setupToken, seconds } =
				pending ??
				proposal(
					record.id,
					record.auth_version,
					Date.now() + PROPOSAL_SECONDS * 1000,
					randomBytes(16).toString('base64url'),
				);

			return {
				...(browser ? { setCookie: proposalCookie(setupToken, seconds) } : {}),
				mfaEnabled: false,
				recoveryCodesRemaining: 0,
				secret,
				otpauth: buildOtpauthUrl({
					secret,
					account: record.email ?? 'user',
					issuer: config.appName,
				}),
				setupToken,
			};
		},

		/** Enroll the proposed TOTP factor once and replace the current credential. */
		async enrollMfa(
			ports: AccountRequestPorts,
			request: Request,
			user: AccountPrincipal,
			input: {
				readonly setupToken: string;
				readonly code: string;
			},
		): Promise<
			| Refused
			| { readonly status: 'unconfirmed' | 'already-enrolled' }
			| { readonly status: 'invalid-setup' | 'invalid-code' }
			| {
					readonly status: 'enrolled';
					readonly recoveryCodes: readonly string[];
					readonly setCookie?: string;
					readonly token?: string;
					readonly expiresAt?: Date;
			  }
		> {
			requireReplacementCredential();

			const id = Number(user.id);

			return identity.withAccount(ports, id, async (record, child) => {
				if (!record?.is_active || record.auth_version !== user.authVersion) {
					throw new ConflictError('MFA configuration changed. Reload and confirm again.');
				}

				const { refused, refund } = await identity.reserveCredential(request, record.email);

				if (refused) {
					return { status: 'refused', response: refused };
				}

				if (
					!hasFreshPasswordConfirmation(
						request,
						id,
						record.auth_version,
						config.passwordConfirmation,
					)
				) {
					return { status: 'unconfirmed' };
				}

				if (record.mfa_enabled) {
					return { status: 'already-enrolled' };
				}

				const setup = readProposal(input.setupToken.trim(), id, record.auth_version);

				if (!setup) {
					return { status: 'invalid-setup' };
				}

				const { secret } = setup;

				const step = findTotpStep(secret, input.code.trim());

				if (step === null) {
					return { status: 'invalid-code' };
				}

				const recoveryCodes = generateRecoveryCodes();

				const changed = await child.database
					.table(child.database.model(User).definition.table)
					.where({ id, is_active: true, auth_version: record.auth_version, mfa_enabled: false })
					.update({
						mfa_secret: context.mfaSecrets.protectMfaSecret(secret),
						mfa_last_totp_step: String(step),
						mfa_enabled: true,
						mfa_recovery_codes: JSON.stringify(
							recoveryCodes.map((item) => hashRecoveryCode(item, pepper)),
						),
					});

				if (changed !== 1) {
					throw new ConflictError('MFA configuration changed. Reload and confirm again.');
				}

				const activeScope = context.session?.(child).store.sessionScopeFromRequest(request);

				await revokeUserSessions(child.database, id);

				const next = { ...record, auth_version: record.auth_version + 1, mfa_enabled: true };

				const replacement = context.session
					? { setCookie: await sessions.startSession(child, request, next, activeScope) }
					: await tokens.createApiToken(child, next, { name: 'MFA enrollment', abilities: [] });

				identity.recordSuccess(child, 'mfa-enrollment', 'mfa');
				await deferAuthEffect(child, refund);

				return { status: 'enrolled', recoveryCodes, ...replacement };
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

			return identity.withAccount(ports, id, async (record, child) => {
				if (!record?.is_active || record.auth_version !== user.authVersion) {
					throw new ConflictError('MFA configuration changed. Reload and confirm again.');
				}

				const { refused, refund } = await identity.reserveCredential(request, record.email);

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
						isPasswordProof(input.password) &&
						(await verifyAccountPassword(input.password, record.password));

				if (!confirmed || !record.mfa_enabled) {
					return { status: 'unconfirmed' } as const;
				}

				const account = await child.database.model(User).findOrFail(id);

				const disabling = input.action === 'disable';

				if (disabling && account.get('is_admin') === true) {
					return { status: 'required' } as const;
				}

				const secondFactor = identity.checkSecondFactor(record, input.code);

				if (!secondFactor.ok) {
					return { status: 'invalid-code' } as const;
				}

				await identity.persistSecondFactor(child, record, secondFactor);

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
				identity.recordSuccess(
					child,
					disabling ? 'mfa-disabled' : 'mfa-recovery-regenerated',
					'mfa',
				);
				await deferAuthEffect(child, refund);

				return { status: 'changed', recoveryCodes } as const;
			});
		},
	};
}
