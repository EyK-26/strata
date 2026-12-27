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

	const consumedAt = now.toISOString();

	const hash = hashOneTimeToken(token, pepper);

	const updated = await executeRows<Record<string, unknown>>(
		sql,
		`UPDATE auth_one_time_tokens
     SET consumed_at = $1
     WHERE purpose = $2
       AND token_hash = $3
       AND consumed_at IS NULL
       AND expires_at > $4 RETURNING user_id`,
		[consumedAt, purpose, hash, consumedAt],
	);

	const userId = updated[0]?.user_id;

	return userId == null ? null : Number(userId);
}

/** Ends an account's sessions, mailed links and API tokens. */
async function revokeUserSessions(sql: SqlClient, userId: number): Promise<void> {
	// The epoch is what every reader compares, so each revocation advances it. Requires the
	// account-state migration; call within the account mutation transaction.
	await executeRows(
		sql,
		`UPDATE users SET session_valid_after = $1, auth_version = auth_version + 1 WHERE id = $2`,
		[new Date().toISOString(), userId],
	);

	await deleteOptionalCredentials(sql, 'sessions', userId);
	await deleteOptionalCredentials(sql, 'auth_one_time_tokens', userId);
	await deleteOptionalCredentials(sql, 'api_tokens', userId);
}

async function deleteOptionalCredentials(
	sql: SqlClient,
	table: 'sessions' | 'api_tokens' | 'auth_one_time_tokens',
	userId: number,
): Promise<void> {
	// Catching undefined_table does not restore an aborted Postgres transaction.
	// Resolve optional storage without issuing a failing statement in that transaction.
	const [row] = await executeRows<{ relation: string | null }>(
		sql,
		`SELECT to_regclass($1) AS relation`,
		[table],
	);

	if (row?.relation == null) {
		return;
	}

	// Concurrent DDL or credential deletion failure must fail the caller.
	// Canonical sessions preserve the native error as the opaque PersistenceError cause.
	await executeRows(sql, `DELETE FROM ${table} WHERE user_id = $1`, [userId]);
}

export {
	AUTH_ONE_TIME_PURPOSES,
	consumeOneTimeToken,
	generateOneTimeToken,
	hashOneTimeToken,
	revokeUserSessions,
};
