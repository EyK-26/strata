import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';

import { hashApiToken, readApiToken, resolveTokenPepper } from '@getstrata/core/auth/tokenHash';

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

test('stored API claims fail closed and coalesce timestamp writes for one minute', () => {
	const now = Date.now();

	const read = (
		abilities: string,
		last_used_at: Date | null = null,
		expires_at: Date | string = new Date(now + 1),
	) => readApiToken({ get: (key) => ({ abilities, last_used_at, expires_at })[key] }, now);

	for (const invalid of ['{', '{}', '[1]', '["*"]', '[""]']) {
		expect(read(invalid)).toBeNull();
	}

	expect(read('[]', null, 'bad')).toBeNull();
	expect(read('[]', null, new Date(now))).toBeNull();
	expect(read('["read"]')).toEqual({ abilities: ['read'], touch: true });
	expect(read('[]', new Date(now - 59999))?.touch).toBe(false);
	expect(read('[]', new Date(now - 60000))?.touch).toBe(true);
});
