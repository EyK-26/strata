import { UnprocessableEntityError } from '@getstrata/core/errors/http';

import type { AuthUserRecord } from '../contracts/authUserDirectory';
import { type MfaSecretCodec, revealMfaSecret } from '../crypto/mfaSecret';
import type { DatabaseSession, TransactionSession } from '../database/session';
import { recoveryCodeMatches } from '../security/recoveryCodes';
import { findTotpStep } from '../security/totp';

import { isAccountActive } from './accountState';
import { verifyAccountPassword } from './password';

/** Verify expensive credentials before acquiring an account transaction or row lock. */
async function preparePasswordVerification(
	password: string,
	storedHash: string | null | undefined,
) {
	const verified = await verifyAccountPassword(password, storedHash);

	return (currentHash: string | null | undefined): boolean =>
		verified && currentHash === storedHash;
}

type PasswordLoginFailure = 'mfa_required' | 'mfa_invalid' | 'account_inactive';

type PasswordLoginSuccess = {
	ok: true;
	consumedRecoveryHash?: string;
	consumedTotpStep?: number;
};

type PasswordLoginDenied = {
	ok: false;
	error: PasswordLoginFailure;
};

type PasswordLoginResult = PasswordLoginSuccess | PasswordLoginDenied;

function parseRecoveryHashes(raw: string | null | undefined): string[] {
	if (!raw?.trim()) {
		return [];
	}

	try {
		const parsed: unknown = JSON.parse(raw);

		return Array.isArray(parsed)
			? parsed.filter((item): item is string => typeof item === 'string')
			: [];
	} catch {
		return [];
	}
}

function completePasswordLogin(
	user: Pick<
		AuthUserRecord,
		'is_active' | 'auth_version' | 'mfa_enabled' | 'mfa_secret' | 'mfa_recovery_codes'
	>,
	options: { mfaCode?: string | null },
	mfaSecrets: MfaSecretCodec,
	pepper = '',
): PasswordLoginResult {
	if (!isAccountActive(user)) {
		return { ok: false, error: 'account_inactive' };
	}

	if (!user.mfa_enabled) {
		return { ok: true };
	}

	const submitted = options.mfaCode?.trim() ?? '';

	if (!submitted) {
		return { ok: false, error: 'mfa_required' };
	}

	const secret = revealMfaSecret(user.mfa_secret, mfaSecrets);

	const step = secret ? findTotpStep(secret, submitted) : null;

	if (step !== null) {
		return { ok: true, consumedTotpStep: step };
	}

	const hashes = parseRecoveryHashes(user.mfa_recovery_codes);

	const matched = hashes.find((hash) => recoveryCodeMatches(submitted, hash, pepper));

	if (matched) {
		return { ok: true, consumedRecoveryHash: matched };
	}

	return { ok: false, error: 'mfa_invalid' };
}

/** The second factor was spent or replaced by the time it was to be consumed. */
function invalidSecondFactor() {
	return new UnprocessableEntityError(
		'That authentication code is not valid.',
		undefined,
		'mfa_invalid',
	);
}

async function persistConsumedRecoveryHash(
	sql: DatabaseSession | TransactionSession,
	userId: number,
	currentRaw: string | null | undefined,
	consumedHash: string | undefined,
): Promise<void> {
	if (!consumedHash) {
		return;
	}

	const hashes = parseRecoveryHashes(currentRaw);

	if (typeof currentRaw !== 'string' || !hashes.includes(consumedHash)) {
		throw invalidSecondFactor();
	}

	const dialect = sql.dialect;

	const rows = await sql.execute({
		text: `UPDATE users SET mfa_recovery_codes = ${dialect.placeholder(1)} WHERE id = ${dialect.placeholder(2)} AND mfa_recovery_codes = ${dialect.placeholder(3)}${dialect.returningClause('id')}`,
		params: [JSON.stringify(hashes.filter((hash) => hash !== consumedHash)), userId, currentRaw],
	});

	if (rows.length !== 1) {
		throw invalidSecondFactor();
	}
}

async function persistAcceptedTotpStep(
	sql: DatabaseSession | TransactionSession,
	userId: number,
	currentSecret: string | null | undefined,
	consumedStep: number | undefined,
): Promise<void> {
	if (consumedStep === undefined) {
		return;
	}

	if (!currentSecret || !Number.isSafeInteger(consumedStep) || consumedStep < 0) {
		throw invalidSecondFactor();
	}

	const dialect = sql.dialect;

	const table = dialect.quoteIdentifier('users');

	const id = dialect.quoteIdentifier('id');

	const secret = dialect.quoteIdentifier('mfa_secret');

	const enabled = dialect.quoteIdentifier('mfa_enabled');

	const step = dialect.quoteIdentifier('mfa_last_totp_step');

	const value = dialect.placeholder(1);

	const rows = await sql.execute({
		text: `UPDATE ${table} SET ${step} = ${value} WHERE ${id} = ${dialect.placeholder(2)} AND ${secret} = ${dialect.placeholder(3)} AND ${enabled} = TRUE AND (${step} IS NULL OR ${step} < ${value})${dialect.returningClause(id)}`,
		params: [consumedStep, userId, currentSecret],
	});

	if (rows.length !== 1) {
		throw invalidSecondFactor();
	}
}

export type { PasswordLoginResult };
export {
	completePasswordLogin,
	parseRecoveryHashes,
	persistAcceptedTotpStep,
	persistConsumedRecoveryHash,
	preparePasswordVerification,
};
