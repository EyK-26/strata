/** What ends an account's credentials, on the tables the framework ships. */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';

import { SQL } from 'bun';

import {
	consumeOneTimeToken,
	generateOneTimeToken,
	revokeUserSessions,
} from '#core/auth/oneTimeToken';
import type { TransactionSession } from '#core/database/session';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { createAccountTables } from '../helpers/definedApplication';
import { createIsolatedPostgres, type IsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';

const PEPPER = 'account-state-token-pepper-of-sufficient-length';

const CREDENTIALS = ['sessions', 'auth_one_time_tokens', 'api_tokens'] as const;

let isolated: IsolatedPostgres;

let sql: SQL;

let owner: Awaited<ReturnType<typeof createNativePersistenceApplication>>;

beforeAll(async () => {
	isolated = await createIsolatedPostgres('account_state');
	sql = new SQL({ ...postgresUrlOptions(isolated.url), max: 1 });
	await createAccountTables(sql);
	owner = await createNativePersistenceApplication({ main: { url: isolated.url, max: 2 } });
});

afterAll(async () => {
	await owner?.close();
	await sql?.close();
	await isolated?.drop();
});

/** Accounts 1 and 2, each with one credential of every kind. */
beforeEach(async () => {
	await sql.unsafe('TRUNCATE users CASCADE');
	await sql.unsafe(`INSERT INTO users (id, name, email, email_lookup, password)
		SELECT id, 'Account', id || '@example.test', id || '@example.test', 'unused' FROM generate_series(1, 2) id`);
	await sql.unsafe(`INSERT INTO sessions (id, user_id, expires_at)
		SELECT 'session-' || id, id, NOW() + INTERVAL '1 hour' FROM users`);
	await sql.unsafe(`INSERT INTO api_tokens (user_id, name, token_hash)
		SELECT id, 'token', 'token-' || id FROM users`);
	await sql.unsafe(`INSERT INTO auth_one_time_tokens (purpose, user_id, token_hash)
		SELECT 'password_reset', id, 'link-' || id FROM users`);
});

const owners = async (table: string) =>
	(await sql.unsafe(`SELECT user_id FROM ${table} ORDER BY user_id`)).map(
		(row: { user_id: number }) => row.user_id,
	);

const account = async (id: number) =>
	(
		await sql.unsafe(
			'SELECT is_active, auth_version, session_valid_after IS NOT NULL AS ended FROM users WHERE id = $1',
			[id],
		)
	)[0];

const inTransaction = <T>(work: (database: TransactionSession) => Promise<T>) =>
	owner.run((database) => database.transaction(work));

test("every revocation advances the account's epoch and removes only its own credentials", async () => {
	await inTransaction((database) => revokeUserSessions(database, 1));
	await inTransaction((database) => revokeUserSessions(database, 1));

	expect(await account(1)).toEqual({ is_active: true, auth_version: 2, ended: true });
	expect(await account(2)).toEqual({ is_active: true, auth_version: 0, ended: false });

	for (const table of CREDENTIALS) {
		expect(await owners(table)).toEqual([2]);
	}
});

test('a failure after the revocation brings back the account and its credentials', async () => {
	await expect(
		inTransaction(async (database) => {
			await database.execute({
				text: 'UPDATE users SET is_active = FALSE WHERE id = 1',
				params: [],
			});
			await revokeUserSessions(database, 1);
			await database.execute({
				text: "INSERT INTO sessions (id, user_id) VALUES ('session-2', 1)",
				params: [],
			});
		}),
	).rejects.toMatchObject({ cause: { code: 'ERR_POSTGRES_SERVER_ERROR', errno: '23505' } });

	expect(await account(1)).toEqual({ is_active: true, auth_version: 0, ended: false });

	for (const table of CREDENTIALS) {
		expect(await owners(table)).toEqual([1, 2]);
	}
});

test('a credential table that cannot be cleared fails the whole revocation', async () => {
	await sql.unsafe('ALTER TABLE api_tokens RENAME TO api_tokens_moved');

	try {
		await expect(
			inTransaction((database) => revokeUserSessions(database, 1)),
		).rejects.toMatchObject({ code: 'DATABASE_OPERATION_FAILED' });
	} finally {
		await sql.unsafe('ALTER TABLE api_tokens_moved RENAME TO api_tokens');
	}

	expect(await account(1)).toMatchObject({ auth_version: 0 });
	expect(await owners('sessions')).toEqual([1, 2]);
});

async function mailedLink(purpose: string, expires = "INTERVAL '1 hour'") {
	const { plain, hash } = generateOneTimeToken(PEPPER);

	await sql.unsafe(
		`INSERT INTO auth_one_time_tokens (purpose, user_id, token_hash, expires_at) VALUES ($1, 1, $2, NOW() + ${expires})`,
		[purpose, hash],
	);

	return (asked = purpose) =>
		inTransaction((database) => consumeOneTimeToken(database, asked, plain, PEPPER));
}

test('a mailed token works once, for its purpose, until it expires', async () => {
	const verify = await mailedLink('email_verify');

	const expired = await mailedLink('email_verify', "INTERVAL '-1 second'");

	expect(await verify('password_reset')).toBeNull();
	expect(await expired()).toBeNull();
	expect(await verify()).toBe(1);
	expect(await verify()).toBeNull();
});

test('of two uses of a mailed token at the same time one gets the account', async () => {
	const verify = await mailedLink('email_verify');

	expect((await Promise.all([verify(), verify()])).sort()).toEqual([1, null]);
});

test('a mailed token can be used again when what it allowed was rolled back', async () => {
	const { plain, hash } = generateOneTimeToken(PEPPER);

	await sql.unsafe(
		"INSERT INTO auth_one_time_tokens (purpose, user_id, token_hash, expires_at) VALUES ('email_verify', 1, $1, NOW() + INTERVAL '1 hour')",
		[hash],
	);

	const use = (database: TransactionSession) =>
		consumeOneTimeToken(database, 'email_verify', plain, PEPPER);

	await expect(
		inTransaction(async (database) => {
			expect(await use(database)).toBe(1);
			throw new Error('the change failed');
		}),
	).rejects.toThrow('the change failed');
	expect(await inTransaction(use)).toBe(1);
});
