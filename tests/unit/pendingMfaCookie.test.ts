import { afterEach, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';

import { matchesAuthVersion } from '@getstrata/core/auth/accountState';
import {
	createPasswordConfirmCookie,
	hasFreshPasswordConfirmation,
	passwordConfirmOptionsFromEnvironment,
} from '@getstrata/core/auth/passwordConfirmCookie';
import {
	clearPendingMfaCookie,
	createPendingMfaCookie,
	pendingMfaCookieOptionsFromEnvironment,
	readPendingMfaCookie,
} from '@getstrata/core/auth/pendingMfaCookie';

import { purposeKey } from '../../src/core/security/purposeKey';

const original = { ...process.env };

afterEach(() => {
	for (const key of Object.keys(process.env)) {
		if (!(key in original)) {
			delete process.env[key];
		}
	}

	Object.assign(process.env, original);
});
const secret = 'fixture-pending-mfa-secret-at-least-32-characters';

const request = (cookie: string) =>
	new Request('http://localhost/login/mfa', {
		headers: { cookie: cookie.split(';')[0] ?? cookie },
	});

function signed(payload: string) {
	return `strata_mfa_pending=${payload}.${createHmac('sha256', purposeKey(secret, 'pending-mfa')).update(`pending-mfa:${payload}`).digest('hex')}`;
}

test('pending MFA proof binds account version and expires without accepting legacy proofs', () => {
	const local = pendingMfaCookieOptionsFromEnvironment({ APP_ENV: 'local' }, secret);

	const header = createPendingMfaCookie(3, 7, local);

	expect(header).toStartWith('strata_mfa_pending=v1.3.7.');
	expect(header).toContain('HttpOnly; SameSite=Lax; Max-Age=600');
	expect(readPendingMfaCookie(request(header), local)).toEqual({ userId: 3, authVersion: 7 });
	expect(matchesAuthVersion(readPendingMfaCookie(request(header), local)?.authVersion, 8)).toBe(
		false,
	);
	for (const value of [
		'',
		'strata_mfa_pending=3.1.old',
		'strata_mfa_pending=%E0%A4%A',
		header.replace('v1.3.7', 'v1.4.7'),
		'strata_mfa_pending=v1.3.7.1.bad',
		signed(`v1.3.7.${Date.now() + 60000}`),
		signed(`v1.3.7.${Date.now() - 601000}`),
		signed(`v1.0.7.${Date.now()}`),
		signed(`v1.03.7.${Date.now()}`),
		signed(`v1.3.-1.${Date.now()}`),
		signed(`v1.9007199254740992.7.${Date.now()}`),
	]) {
		expect(readPendingMfaCookie(request(value), local)).toBeNull();
	}

	expect(clearPendingMfaCookie(local)).toContain('Max-Age=0');
	const staging = pendingMfaCookieOptionsFromEnvironment({ APP_ENV: 'staging' }, secret);

	expect(createPendingMfaCookie(3, 7, staging)).toContain('Secure');
	expect(clearPendingMfaCookie(staging)).toContain('Secure');
	for (const version of [-1, NaN, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
		expect(() => createPendingMfaCookie(3, version, local)).toThrow();
	}

	expect(() => createPendingMfaCookie(0, 0, local)).toThrow();
	expect(() => createPendingMfaCookie(1, 0, { ...local, secret: '' })).toThrow();
});

test('the pending MFA cookie carries the app key prefix like the other auth cookies', () => {
	for (const [env, name] of [
		[{ APP_ENV: 'local' }, 'strata_mfa_pending'],
		[{ APP_ENV: 'local', APP_KEY_PREFIX: 'forum' }, 'forum_mfa_pending'],
		[{ APP_ENV: 'production', APP_KEY_PREFIX: ' forum ' }, '__Host-forum_mfa_pending'],
	] as const) {
		const options = pendingMfaCookieOptionsFromEnvironment(env, secret);

		expect(Object.isFrozen(options)).toBe(true);
		const header = createPendingMfaCookie(3, 7, options);

		expect(header).toStartWith(`${name}=v1.3.7.`);
		expect(clearPendingMfaCookie(options)).toStartWith(`${name}=;`);
		expect(readPendingMfaCookie(request(header), options)).toEqual({ userId: 3, authVersion: 7 });
	}

	// Another application's proof on the same host is not this application's proof.
	const forum = pendingMfaCookieOptionsFromEnvironment({ APP_KEY_PREFIX: 'forum' }, secret);

	const shop = pendingMfaCookieOptionsFromEnvironment({ APP_KEY_PREFIX: 'shop' }, secret);

	expect(readPendingMfaCookie(request(createPendingMfaCookie(3, 7, forum)), shop)).toBeNull();
	for (const cookieName of ['', '  ']) {
		expect(() => createPendingMfaCookie(3, 7, { ...forum, cookieName })).toThrow(
			'A pending MFA cookie name is required.',
		);
		expect(() => readPendingMfaCookie(request('x=1'), { ...forum, cookieName })).toThrow(
			'A pending MFA cookie name is required.',
		);
	}
});

test('password confirmation optionally binds the same account epoch and fails malformed cookies closed', () => {
	process.env.APP_ENV = 'local';
	process.env.SESSION_SECRET = secret;
	const legacy = createPasswordConfirmCookie(
		3,
		undefined,
		passwordConfirmOptionsFromEnvironment(process.env),
	);

	const current = createPasswordConfirmCookie(
		3,
		4,
		passwordConfirmOptionsFromEnvironment(process.env),
	);

	expect(
		hasFreshPasswordConfirmation(
			request(legacy),
			3,
			undefined,
			passwordConfirmOptionsFromEnvironment(process.env),
		),
	).toBe(true);
	expect(
		hasFreshPasswordConfirmation(
			request(legacy),
			3,
			4,
			passwordConfirmOptionsFromEnvironment(process.env),
		),
	).toBe(false);
	expect(
		hasFreshPasswordConfirmation(
			request(current),
			3,
			4,
			passwordConfirmOptionsFromEnvironment(process.env),
		),
	).toBe(true);
	expect(
		hasFreshPasswordConfirmation(
			request(current),
			3,
			5,
			passwordConfirmOptionsFromEnvironment(process.env),
		),
	).toBe(false);
	expect(
		hasFreshPasswordConfirmation(
			request(current.replace('.4.', '.04.')),
			3,
			4,
			passwordConfirmOptionsFromEnvironment(process.env),
		),
	).toBe(false);
	expect(
		hasFreshPasswordConfirmation(
			request(`${legacy.split('=')[0]}=%E0%A4%A`),
			3,
			4,
			passwordConfirmOptionsFromEnvironment(process.env),
		),
	).toBe(false);
	expect(() =>
		createPasswordConfirmCookie(3, -1, passwordConfirmOptionsFromEnvironment(process.env)),
	).toThrow();
});
