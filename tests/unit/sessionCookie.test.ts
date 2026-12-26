import { describe, expect, test } from 'bun:test';

import {
	clearSessionCookie,
	sessionBrowserCookieName,
	sessionTtlSeconds,
} from '#core/auth/sessionCookie';

describe('sessionCookie', () => {
	test('uses one browser cookie name for production and local session paths', () => {
		expect(sessionBrowserCookieName('shop_session', false)).toBe('shop_session');
		expect(sessionBrowserCookieName('shop_session', true)).toBe('__Host-shop_session');
	});

	test('clears the cookie under its browser name, Secure in production', () => {
		expect(clearSessionCookie({ cookieName: 'shop_session', production: true })).toBe(
			'__Host-shop_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure',
		);
		expect(clearSessionCookie({ cookieName: 'shop_session', production: false })).not.toContain(
			'Secure',
		);
	});

	test('reads the session length, 14 days by default', () => {
		expect(sessionTtlSeconds({})).toBe(14 * 24 * 60 * 60);
		expect(sessionTtlSeconds({ SESSION_TTL_SECONDS: '120' })).toBe(120);
	});
});
