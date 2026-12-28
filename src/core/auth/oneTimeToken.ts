import { randomBytes } from 'node:crypto';

import type { DatabaseSession, TransactionSession } from '../database/session';

import { hashApiToken } from './tokenHash';

const AUTH_ONE_TIME_PURPOSES = {
	passwordReset: 'password_reset',
	emailVerify: 'email_verify',
} as const;

function generateOneTimeToken(pepper: string): { plain: string; hash: string } {
	const plain = randomBytes(32).toString('hex');

	return { plain, hash: hashApiToken(plain, pepper) };
}

function hashOneTimeToken(plain: string, pepper: string): string {
	return hashApiToken(plain.trim(), pepper);
}

type SqlClient = DatabaseSession | TransactionSession;

function executeRows<R>(
	sql: SqlClient,
	text: string,
	params: readonly unknown[] = [],
): Promise<readonly R[]> {
	return sql.execute<R>({ text, params });
}

/** The account a live token names, or null. A token works once: using it deletes it. */
async function consumeOneTimeToken(
	sql: SqlClient,
	purpose: string,
	plain: string,
	pepper: string,
	now = new Date(),
): Promise<number | null> {
	const token = plain.trim();

	if (!token) {
		return null;
	}

	const [used] = await executeRows<Record<string, unknown>>(
		sql,
		`DELETE FROM auth_one_time_tokens
     WHERE purpose = $1 AND token_hash = $2 AND expires_at > $3 RETURNING user_id`,
		[purpose, hashOneTimeToken(token, pepper), now.toISOString()],
	);

	const userId = used?.user_id;

	return userId == null ? null : Number(userId);
}

/** Ends an account's sessions, mailed links and API tokens. */
async function revokeUserSessions(sql: SqlClient, userId: number): Promise<void> {
	// The epoch is what every reader compares, so each revocation advances it. Call it within the
	// transaction that changes the account.
	await executeRows(
		sql,
		`UPDATE users SET session_valid_after = $1, auth_version = auth_version + 1 WHERE id = $2`,
		[new Date().toISOString(), userId],
	);

	for (const table of ['sessions', 'auth_one_time_tokens', 'api_tokens']) {
		await executeRows(sql, `DELETE FROM ${table} WHERE user_id = $1`, [userId]);
	}
}

export {
	AUTH_ONE_TIME_PURPOSES,
	consumeOneTimeToken,
	generateOneTimeToken,
	hashOneTimeToken,
	revokeUserSessions,
};
