import { expect, mock, test } from 'bun:test';

import { BasicAuthGuard, CredentialAdmissionError } from '@getstrata/core/auth/basicAuthGuard';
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
		accounts: {
			findByIdOrThrow: async () => ({ id: 7, role: 'member', is_active: true, auth_version: 0 }),
		},
		credentials: { verifyCredentials: async () => ({ id: 7, role: 'member' }) },
		mfaSecrets: createMfaSecretCodec({ FEATURE_MFA: 'false' }),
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
		accounts: {
			findByIdOrThrow: async () => ({ id: 7, role: 'member', is_active: true, auth_version: 0 }),
		},
		credentials: { verifyCredentials: async () => null },
		mfaSecrets: createMfaSecretCodec({ FEATURE_MFA: 'false' }),
		persistRecovery: async () => true,
		authEvents: new AuthEvents({ info: failure, warn: failure }),
	});

	const request = new Request('https://example.test', {
		headers: { authorization: `Basic ${btoa('private@example.test:password')}` },
	});

	expect((await guard.authenticate(request)).status).toBe('invalid');
});

test('Basic logging distinguishes a rejected quota from unavailable authentication', async () => {
	const info = mock(() => {});

	const warn = mock((_message: string, _context?: Record<string, unknown>) => {});

	const failure = new Error('private credential backend failure');

	const verifyCredentials = mock(async () => {
		throw failure;
	});

	const guard = new BasicAuthGuard({
		accounts: {
			findByIdOrThrow: async () => ({ id: 7, role: 'member', is_active: true, auth_version: 0 }),
		},
		credentials: { verifyCredentials },
		mfaSecrets: createMfaSecretCodec({ FEATURE_MFA: 'false' }),
		persistRecovery: async () => true,
		authEvents: new AuthEvents({ info, warn }),
		credentialAdmission: async (request) => {
			const path = new URL(request.url).pathname;

			if (path === '/limited') {
				return new Response(null, { status: 429 });
			}

			if (path === '/unavailable') {
				return new Response(null, { status: 503 });
			}
		},
	});

	for (const [path, status] of [
		['limited', 429],
		['unavailable', 503],
	] as const) {
		const request = new Request(`https://example.test/${path}`, {
			headers: { authorization: `Basic ${btoa('private@example.test:password')}` },
		});

		const outcome = await guard.authenticate(request);

		expect(outcome.status).toBe('error');

		if (outcome.status === 'error') {
			expect(outcome.error).toBeInstanceOf(CredentialAdmissionError);
			expect(outcome.error).toMatchObject({ response: { status } });
		}
	}

	expect(verifyCredentials).not.toHaveBeenCalled();
	const backend = await guard.authenticate(
		new Request('https://example.test/backend', {
			headers: { authorization: `Basic ${btoa('private@example.test:password')}` },
		}),
	);

	expect(backend).toMatchObject({ status: 'error', error: failure });
	expect(verifyCredentials).toHaveBeenCalledTimes(1);
	expect(info).not.toHaveBeenCalled();
	expect(warn.mock.calls).toEqual([
		['Security event', { event: 'auth.login', outcome: 'rate-limited', mechanism: 'basic' }],
		['Security event', { event: 'auth.login', outcome: 'unavailable', mechanism: 'basic' }],
		['Security event', { event: 'auth.login', outcome: 'unavailable', mechanism: 'basic' }],
	]);
});
