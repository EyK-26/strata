import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';

import { hashApiToken, resolveTokenPepper } from '@getstrata/core/auth/tokenHash';

describe('hashApiToken', () => {
	test('hashes with the explicit pepper and rejects an absent key', () => {
		const pepper = 'fixture-owned-pepper';

		expect(hashApiToken('token-value', pepper)).toBe(
			createHmac('sha256', pepper).update('token-value').digest('hex'),
		);
		expect(hashApiToken('token-value', pepper)).toMatch(/^[a-f0-9]{64}$/);
		expect(hashApiToken('token-value', 'other-owner')).not.toBe(
			hashApiToken('token-value', pepper),
		);
		expect(() => hashApiToken('token-value', '')).toThrow('Explicit token pepper secret');
	});

	test('resolves only the supplied environment and keeps development owners separate', () => {
		const owner = { TOKEN_HASH_PEPPER: 'custom-pepper-value' };

		expect(resolveTokenPepper(owner)).toBe('custom-pepper-value');
		expect(resolveTokenPepper({ APP_ENV: 'local', APP_KEY_PREFIX: 'pepper-owner-a' })).toBe(
			resolveTokenPepper({ APP_ENV: 'local', APP_KEY_PREFIX: 'pepper-owner-a' }),
		);
		expect(resolveTokenPepper({ APP_ENV: 'local', APP_KEY_PREFIX: 'pepper-owner-a' })).not.toBe(
			resolveTokenPepper({ APP_ENV: 'local', APP_KEY_PREFIX: 'pepper-owner-b' }),
		);
		expect(() => resolveTokenPepper({ APP_ENV: 'production' })).toThrow('TOKEN_HASH_PEPPER');
	});
});
