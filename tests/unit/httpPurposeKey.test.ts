import { expect, test } from 'bun:test';

import { appCookieName } from '#core/runtime/appKeyPrefix';

import { browserCookieName } from '../../src/core/security/cookie';
import { purposeKey } from '../../src/core/security/purposeKey';

test('a shared application secret yields distinct stable HTTP purpose keys', () => {
	const secret = 'fixture-master-secret-for-http-tests';

	const keys = [
		'session',
		'password-confirm',
		'pending-mfa',
		'flash',
		'csrf',
		'signed-url',
		'oauth-state',
		'saml-state',
		'oidc-pkce',
		'oauth-pkce',
	] as const;

	const material = keys.map((purpose) => purposeKey(secret, purpose).toString('hex'));

	expect(new Set(material).size).toBe(keys.length);
	expect(material[0]).toBe(purposeKey(secret, 'session').toString('hex'));
	expect(material[0]).not.toBe(purposeKey('another-master', 'session').toString('hex'));
	expect(purposeKey(secret, 'session')).toHaveLength(32);
});

test('host cookie policy handles app prefixes and custom names exactly once', () => {
	const env = { APP_ENV: 'production', APP_KEY_PREFIX: 'shop' };

	expect(appCookieName('session', env)).toBe('__Host-shop_session');
	expect(appCookieName('csrf', env, ' custom ')).toBe('__Host-custom');
	expect(appCookieName('csrf', env, '__Host-custom')).toBe('__Host-custom');
	expect(browserCookieName('shop_session', false)).toBe('shop_session');
});
