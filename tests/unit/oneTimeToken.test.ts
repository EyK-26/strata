import { describe, expect, test } from 'bun:test';

import {
	AUTH_ONE_TIME_PURPOSES,
	consumeOneTimeToken,
	generateOneTimeToken,
	hashOneTimeToken,
} from '#core/auth/oneTimeToken';
import { resolveTokenPepper } from '#core/auth/tokenHash';
import type { DatabaseSession } from '#core/database/session';

import { type SqlFixture, withTables } from '../helpers/boundTableHarness';

function withSql<T>(
	sql: SqlFixture,
	work: (selected: DatabaseSession) => T | Promise<T>,
): Promise<T> {
	return withTables(sql, [], (_tables, selected) => work(selected));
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
});
