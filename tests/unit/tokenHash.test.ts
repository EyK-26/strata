import { afterEach, describe, expect, test } from 'bun:test';

import { hashApiToken, resolveTokenPepper } from '@getstrata/core/auth/tokenHash';

import { TEST_ADMIN_API_TOKEN } from '../../src/domain/auth';

describe('hashApiToken', () => {
	const originalPepper = process.env.TOKEN_HASH_PEPPER;

	afterEach(() => {
		if (originalPepper === undefined) {
			delete process.env.TOKEN_HASH_PEPPER;
		} else {
			process.env.TOKEN_HASH_PEPPER = originalPepper;
		}
	});

	test('returns a stable sha256 hex digest', () => {
		expect(hashApiToken(TEST_ADMIN_API_TOKEN)).toBe(hashApiToken(TEST_ADMIN_API_TOKEN));
		expect(hashApiToken(TEST_ADMIN_API_TOKEN)).toMatch(/^[a-f0-9]{64}$/);
	});

	test('uses HMAC when a custom pepper is configured', () => {
		process.env.TOKEN_HASH_PEPPER = 'custom-pepper-value';

		expect(resolveTokenPepper()).toBe('custom-pepper-value');
		expect(hashApiToken('token-value')).toMatch(/^[a-f0-9]{64}$/);
	});

	test('falls back to a random pepper per app prefix outside production, never one named after the app', () => {
		const previousPrefix = process.env.APP_KEY_PREFIX;

		delete process.env.TOKEN_HASH_PEPPER;
		delete process.env.APP_KEY_PREFIX;

		try {
			const pepper = resolveTokenPepper();

			expect(pepper).not.toContain('strata');
			expect(resolveTokenPepper()).toBe(pepper);
			// Two apps in one process never share a development pepper.
			process.env.APP_KEY_PREFIX = 'forum';
			expect(resolveTokenPepper()).not.toBe(pepper);
			expect(resolveTokenPepper()).not.toContain('forum');
		} finally {
			if (previousPrefix === undefined) {
				delete process.env.APP_KEY_PREFIX;
			} else {
				process.env.APP_KEY_PREFIX = previousPrefix;
			}
		}
	});
});
