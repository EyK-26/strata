import { describe, expect, test } from 'bun:test';

import {
	AUTH_ONE_TIME_PURPOSES,
	consumeOneTimeToken,
	generateOneTimeToken,
	hashOneTimeToken,
	revokeUserSessions,
} from '@getstrata/core/auth/oneTimeToken';
import { resolveTokenPepper } from '@getstrata/core/auth/tokenHash';
import type { DatabaseSession } from '@getstrata/core/database/session';

import { type SqlFixture, withRepositories } from '../helpers/boundRepositoryHarness';

function withSql<T>(
	sql: SqlFixture,
	work: (selected: DatabaseSession) => T | Promise<T>,
): Promise<T> {
	return withRepositories(sql, [], (_repositories, selected) => work(selected), 'pgsql');
}

/** A fake connection whose `to_regclass` lookup finds every table named in `present`. */
function relationLookup(present: readonly string[]) {
	return (query: string, params: readonly unknown[]) =>
		query.includes('to_regclass')
			? [{ relation: present.includes(String(params[0])) ? params[0] : null }]
			: undefined;
}

describe('oneTimeToken', () => {
	test('generates a hashed token pair', () => {
		const token = generateOneTimeToken(resolveTokenPepper(process.env));

		expect(token.plain).toMatch(/^[a-f0-9]{64}$/u);
		expect(token.hash).toBe(hashOneTimeToken(token.plain, resolveTokenPepper(process.env)));
		expect(token.hash).not.toBe(token.plain);
		expect(hashOneTimeToken(`  ${token.plain}  `, resolveTokenPepper(process.env))).toBe(
			token.hash,
		);
	});

	test('exposes reset and verify purposes', () => {
		expect(AUTH_ONE_TIME_PURPOSES.passwordReset).toBe('password_reset');
		expect(AUTH_ONE_TIME_PURPOSES.emailVerify).toBe('email_verify');
	});

	test('postgres token consumption and revocation bind dialect-compatible timestamps', async () => {
		const now = new Date('2026-10-19T09:25:53.338Z');

		const calls: { query: string; params: readonly unknown[] }[] = [];

		const sql = {
			async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
				calls.push({ query, params });

				if (query.includes('to_regclass')) {
					return [{ relation: params[0] }] as T[];
				}

				return [{ user_id: 7 }] as T[];
			},
		};

		await withSql(sql, async (selected) => {
			expect(
				await consumeOneTimeToken(
					selected,
					'email_verify',
					'test',
					resolveTokenPepper(process.env),
					now,
				),
			).toBe(7);
			await revokeUserSessions(selected, 7);
		});
		const expected = now.toISOString();

		expect(calls[0]?.params[0]).toBe(expected);
		expect(calls[0]?.params[3]).toBe(expected);
		const revoked = calls.find((call) => call.query.includes('session_valid_after'));

		expect(revoked?.query).toContain('auth_version = auth_version + 1');
		expect(revoked?.params[1]).toBe(7);
		expect(revoked?.params[0]).toMatch(/^\d{4}-.*Z$/);
	});

	test('consumeOneTimeToken returns null for an empty token', async () => {
		const sql = {
			async unsafe<T>(): Promise<T[]> {
				return [{ user_id: 1 }] as T[];
			},
		};

		await withSql(sql, async (selected) => {
			expect(
				await consumeOneTimeToken(
					selected,
					AUTH_ONE_TIME_PURPOSES.passwordReset,
					'   ',
					resolveTokenPepper(process.env),
				),
			).toBeNull();
		});
	});

	test('consumeOneTimeToken uses a returning row on postgres', async () => {
		const issued = generateOneTimeToken(resolveTokenPepper(process.env));

		const queries: string[] = [];

		const sql = {
			async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
				queries.push(query);
				expect(params[2]).toBe(issued.hash);

				return [{ user_id: 9 }] as T[];
			},
		};

		await withSql(sql, async (selected) => {
			expect(
				await consumeOneTimeToken(
					selected,
					AUTH_ONE_TIME_PURPOSES.passwordReset,
					issued.plain,
					resolveTokenPepper(process.env),
				),
			).toBe(9);
		});
		expect(queries[0]).toContain('consumed_at IS NULL');
		expect(queries[0]).toContain('RETURNING');
	});

	test('consumeOneTimeToken returns null when returning misses', async () => {
		const issued = generateOneTimeToken(resolveTokenPepper(process.env));

		const sql = {
			async unsafe<T>(): Promise<T[]> {
				return [] as T[];
			},
		};

		await withSql(sql, async (selected) => {
			expect(
				await consumeOneTimeToken(
					selected,
					AUTH_ONE_TIME_PURPOSES.emailVerify,
					issued.plain,
					resolveTokenPepper(process.env),
				),
			).toBeNull();
		});
	});

	test('revokeUserSessions advances the epoch, updates the watermark and deletes sessions and tokens', async () => {
		const queries: string[] = [];

		const lookup = relationLookup(['sessions', 'api_tokens']);

		const sql = {
			async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
				queries.push(query);

				return (lookup(query, params) ?? []) as T[];
			},
		};

		await withSql(sql, (selected) => revokeUserSessions(selected, 3));
		expect(queries[0]).toContain('session_valid_after');
		// Every revocation advances the epoch, which is what the readers compare.
		expect(queries[0]).toContain('auth_version = auth_version + 1');
		expect(queries.filter((query) => query.startsWith('DELETE'))).toEqual([
			'DELETE FROM sessions WHERE user_id = $1',
			'DELETE FROM api_tokens WHERE user_id = $1',
		]);
	});

	test('revokeUserSessions can keep api tokens', async () => {
		const queries: string[] = [];

		const lookup = relationLookup(['sessions', 'api_tokens']);

		const sql = {
			async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
				queries.push(query);

				return (lookup(query, params) ?? []) as T[];
			},
		};

		await withSql(sql, (selected) => revokeUserSessions(selected, 3, { revokeApiTokens: false }));
		expect(queries.some((query) => query.includes('DELETE FROM api_tokens'))).toBe(false);
	});

	test('revokeUserSessions omits a missing sessions table before attempting deletion', async () => {
		const lookup = relationLookup(['api_tokens']);

		const sql = {
			async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
				if (query.includes('DELETE FROM sessions')) {
					throw new Error('relation "sessions" does not exist');
				}

				return (lookup(query, params) ?? []) as T[];
			},
		};

		await expect(
			withSql(sql, (selected) => revokeUserSessions(selected, 8)),
		).resolves.toBeUndefined();
	});

	test('revokeUserSessions rethrows a real delete error', async () => {
		const lookup = relationLookup(['sessions', 'api_tokens']);

		const sql = {
			async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
				if (query.includes('DELETE FROM sessions')) {
					throw new Error('connection reset');
				}

				return (lookup(query, params) ?? []) as T[];
			},
		};

		await expect(withSql(sql, (selected) => revokeUserSessions(selected, 8))).rejects.toMatchObject(
			{
				code: 'DATABASE_OPERATION_FAILED',
				cause: expect.objectContaining({ message: 'connection reset' }),
			},
		);
	});

	test('revokeUserSessions omits a missing api_tokens table before attempting deletion', async () => {
		const lookup = relationLookup(['sessions']);

		const sql = {
			async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
				if (query.includes('DELETE FROM api_tokens')) {
					throw new Error('relation "api_tokens" does not exist');
				}

				return (lookup(query, params) ?? []) as T[];
			},
		};

		await expect(
			withSql(sql, (selected) => revokeUserSessions(selected, 8)),
		).resolves.toBeUndefined();
	});

	test('revokeUserSessions rethrows a real api token delete error', async () => {
		const lookup = relationLookup(['sessions', 'api_tokens']);

		const sql = {
			async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
				if (query.includes('DELETE FROM api_tokens')) {
					throw new Error('deadlock');
				}

				return (lookup(query, params) ?? []) as T[];
			},
		};

		await expect(withSql(sql, (selected) => revokeUserSessions(selected, 8))).rejects.toMatchObject(
			{
				code: 'DATABASE_OPERATION_FAILED',
				cause: expect.objectContaining({ message: 'deadlock' }),
			},
		);
	});

	test('Postgres concurrent DDL errors after optional-table lookup fail closed', async () => {
		const queries: string[] = [];

		const sql = {
			async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
				queries.push(query);

				if (query.includes('to_regclass')) {
					return [{ relation: params[0] }] as T[];
				}

				if (query.includes('DELETE')) {
					throw new Error('relation does not exist');
				}

				return [] as T[];
			},
		};

		await expect(withSql(sql, (selected) => revokeUserSessions(selected, 8))).rejects.toMatchObject(
			{
				code: 'DATABASE_OPERATION_FAILED',
				cause: expect.objectContaining({ message: 'relation does not exist' }),
			},
		);
		expect(queries.some((query) => query.includes('to_regclass'))).toBe(true);
	});
});
