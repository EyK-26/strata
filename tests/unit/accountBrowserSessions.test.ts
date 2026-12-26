import { expect, test } from 'bun:test';

import { createBrowserSessions } from '../../src/bootstrap/auth/browserSessions';

test('browser transitions check the login path and require only configured proofs', () => {
	const sessions = createBrowserSessions({
		intendedUrl: { cookieName: 'intended', production: false, ttlSeconds: 30 },
		config: {
			passwordConfirmation: {
				apiTokenScheme: undefined,
				cookieName: 'confirmation',
				secret: 'test',
				production: false,
				ttlSeconds: 60,
			},
			enterpriseSession: () => undefined,
			sessionCookie: { cookieName: 'session', maxAgeSeconds: 60, production: false },
		},
	});

	const destination = (path: string) =>
		sessions.requestedLoginDestination(new Request(`https://app.test${path}`));

	expect(destination('/login?redirect=%2Forders%3Fpage%3D2')).toBe('/orders?page=2');
	expect(destination('/login/mfa?redirect=%2Forders')).toBe('/orders');
	expect(destination('/account?redirect=%2Forders')).toBeNull();
	expect(destination('/login?redirect=https%3A%2F%2Fother.test')).toBeNull();
	expect(() => sessions.pendingMfa()).toThrow('requires MFA and the session guard');
	expect(() => sessions.rotateBrowserCsrf(new Response())).toThrow('require CSRF configuration');
});
