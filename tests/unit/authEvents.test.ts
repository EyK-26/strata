import { expect, mock, test } from 'bun:test';

import { BasicAuthGuard } from '@getstrata/core/auth/basicAuthGuard';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import { AuthEvents, logSecurityEvent } from '@getstrata/core/security/securityEvents';

test('auth events use the injected logger with only fixed labels', () => {
	const info = mock((_message: string, _context?: Record<string, unknown>) => {});

	const warn = mock((_message: string, _context?: Record<string, unknown>) => {});

	const logger = { info, warn };

	const events = new AuthEvents(logger);

	events.record('login', 'success', 'password');
	Reflect.apply(events.record, events, ['login', 'denied', 'private@example.test']);
	logSecurityEvent('invalid event', {}, logger);
	logSecurityEvent(
		'custom.audit',
		{ user_id: 7, token: 'private', path: '/private/record' },
		logger,
	);

	expect(info.mock.calls).toEqual([
		['Security event', { event: 'auth.login', outcome: 'success', mechanism: 'password' }],
	]);
	expect(warn.mock.calls).toEqual([['Security event', { event: 'custom.audit' }]]);
});

test('one Basic credential attempt records one decision, even with multiple readers', async () => {
	const info = mock((_message: string, _context?: Record<string, unknown>) => {});

	const warn = mock((_message: string, _context?: Record<string, unknown>) => {});

	const events = new AuthEvents({ info, warn });

	const guard = new BasicAuthGuard({
		accounts: { findByIdOrThrow: async () => ({ id: 7, role: 'member' }) },
		credentials: { verifyCredentials: async () => ({ id: 7, role: 'member' }) },
		mfaSecrets: createMfaSecretCodec({}),
		persistRecovery: async () => true,
		authEvents: events,
	});

	const request = new Request('https://example.test/secret/7', {
		headers: { authorization: `Basic ${btoa('private@example.test:password')}` },
	});

	expect((await guard.authenticate(new Request('https://example.test'))).status).toBe('absent');
	const results = await Promise.all([guard.authenticate(request), guard.authenticate(request)]);

	expect(results.map(({ status }) => status)).toEqual(['authenticated', 'authenticated']);
	expect(info.mock.calls).toEqual([
		['Security event', { event: 'auth.login', outcome: 'success', mechanism: 'basic' }],
	]);
	expect(warn).not.toHaveBeenCalled();
});

test('a failed logging sink cannot replace an authentication outcome', async () => {
	const failure = () => {
		throw new Error('injected sink failure');
	};

	const guard = new BasicAuthGuard({
		accounts: { findByIdOrThrow: async () => ({ id: 7, role: 'member' }) },
		credentials: { verifyCredentials: async () => null },
		mfaSecrets: createMfaSecretCodec({}),
		persistRecovery: async () => true,
		authEvents: new AuthEvents({ info: failure, warn: failure }),
	});

	const request = new Request('https://example.test', {
		headers: { authorization: `Basic ${btoa('private@example.test:password')}` },
	});

	expect((await guard.authenticate(request)).status).toBe('invalid');
});
