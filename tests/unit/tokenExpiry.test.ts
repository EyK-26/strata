import { afterEach, describe, expect, test } from 'bun:test';

import { resolveDefaultTokenExpiryDays } from '@getstrata/core/security/tokenExpiry';

import { restoreEnvVar } from '../helpers/restoreEnv';

describe('resolveDefaultTokenExpiryDays', () => {
	const previous = process.env.API_TOKEN_DEFAULT_EXPIRY_DAYS;

	afterEach(() => {
		if (previous === undefined) {
			delete process.env.API_TOKEN_DEFAULT_EXPIRY_DAYS;
		} else {
			restoreEnvVar('API_TOKEN_DEFAULT_EXPIRY_DAYS', previous);
		}
	});

	test('uses 30 days when the env var is unset', () => {
		delete process.env.API_TOKEN_DEFAULT_EXPIRY_DAYS;

		expect(resolveDefaultTokenExpiryDays(process.env.API_TOKEN_DEFAULT_EXPIRY_DAYS)).toBe(30);
	});

	test('uses 30 days for blank values', () => {
		process.env.API_TOKEN_DEFAULT_EXPIRY_DAYS = '   ';

		expect(resolveDefaultTokenExpiryDays(process.env.API_TOKEN_DEFAULT_EXPIRY_DAYS)).toBe(30);
	});

	test('rejects invalid integers', () => {
		process.env.API_TOKEN_DEFAULT_EXPIRY_DAYS = '0';
		expect(() =>
			resolveDefaultTokenExpiryDays(process.env.API_TOKEN_DEFAULT_EXPIRY_DAYS),
		).toThrow();

		process.env.API_TOKEN_DEFAULT_EXPIRY_DAYS = 'abc';
		expect(() =>
			resolveDefaultTokenExpiryDays(process.env.API_TOKEN_DEFAULT_EXPIRY_DAYS),
		).toThrow();
	});

	test('returns positive integer day counts', () => {
		process.env.API_TOKEN_DEFAULT_EXPIRY_DAYS = '7';

		expect(resolveDefaultTokenExpiryDays(process.env.API_TOKEN_DEFAULT_EXPIRY_DAYS)).toBe(7);
	});
});
