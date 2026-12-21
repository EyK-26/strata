import { hashOneTimeToken, revokeUserSessions } from '@getstrata/core/auth/oneTimeToken';
import { verifyAccountPassword } from '@getstrata/core/auth/password';
import { hasFreshPasswordConfirmation } from '@getstrata/core/auth/passwordConfirmCookie';
import { parseRecoveryHashes } from '@getstrata/core/auth/passwordLogin';
import { ConflictError } from '@getstrata/core/errors/http';
import { hasValidSignature, temporarySignedUrl } from '@getstrata/core/http/signedUrl';
import { generateRecoveryCodes, hashRecoveryCode } from '@getstrata/core/security/recoveryCodes';
import {
	buildOtpauthUrl,
	findTotpStep,
	generateTotpSecret,
	isValidTotpEnrollmentSecret,
} from '@getstrata/core/security/totp';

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

export function createMfaEnrollment(
	context: Pick<AccountFlowContext, 'mfaSecrets' | 'session'> &
		AccountQueries<'directory'> &
		AccountSettings<
			'appName' | 'appUrl' | 'passwordConfirmation' | 'signatureSecret' | 'tokenPepper'
		>,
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
	tokens: Pick<ReturnType<typeof createAccountCredentials>, 'createApiToken'>,
) {
	const { accounts, config } = context;

	const pepper = config.tokenPepper;

	return {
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

			return identity.withAccount(ports, id, async (record, child) => {
				if (!record?.is_active || record.auth_version !== user.authVersion) {
					throw new ConflictError('MFA configuration changed. Reload and confirm again.');
				}

				const { refused, refund } = await identity.reserveCredential(request, record.email);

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
							!isPasswordProof(input.password) ||
							!(await verifyAccountPassword(input.password, record.password))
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
					? { setCookie: await sessions.startSession(child, request, next, activeScope) }
					: await tokens.createApiToken(child, next, { name: 'MFA enrollment', abilities: [] });

				identity.recordSuccess(child, 'mfa-enrollment', 'mfa');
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
