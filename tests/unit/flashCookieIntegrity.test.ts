import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { createHmac } from 'node:crypto';

import {
	createFlashCookie,
	type FlashSessionOptions,
	pullFlash,
} from '@getstrata/core/http/flashSession';

import { purposeKey } from '../../src/core/security/purposeKey';

const options: FlashSessionOptions = {
	cookieName: 'test_flash',
	secret: 'flash-integrity-secret',
	production: false,
};

afterEach(() => {
	setSystemTime();
});

function requestWithFlash(value: string): Request {
	return new Request('http://example.test/', {
		headers: { cookie: `${options.cookieName}=${encodeURIComponent(value)}` },
	});
}

function cookieValue(setCookie: string): string {
	return decodeURIComponent(setCookie.split(';')[0]?.split('=').slice(1).join('=') ?? '');
}

/** Signs an arbitrary payload the way the framework does, so only the payload contents are wrong. */
function signedValue(payloadJson: string, issuedAt = Date.now()): string {
	const payload = Buffer.from(payloadJson, 'utf8').toString('base64url');

	const signature = createHmac('sha256', purposeKey(options.secret, 'flash'))
		.update(`${payload}.${issuedAt}`)
		.digest('hex');

	return `${payload}.${issuedAt}.${signature}`;
}

describe('flash cookie integrity', () => {
	test('a correctly signed cookie round-trips', () => {
		const value = cookieValue(createFlashCookie({ level: 'info', message: 'Hi.' }, options));

		expect(pullFlash(requestWithFlash(value), options)).toEqual({ level: 'info', message: 'Hi.' });
		expect(
			pullFlash(requestWithFlash(signedValue('{"level":"error","message":"x"}')), options),
		).toEqual({ level: 'error', message: 'x' });
	});

	test('cookies with a missing or empty signature, timestamp or payload segment are ignored', () => {
		const [payload, issuedAt, signature] = signedValue('{"level":"info","message":"m"}').split('.');

		for (const value of [
			`${payload}.${issuedAt}`,
			`${payload}.${issuedAt}.`,
			`${payload}..${signature}`,
			`.${issuedAt}.${signature}`,
		]) {
			expect(pullFlash(requestWithFlash(value), options)).toBeNull();
		}
	});

	test('a flash older than its 60 second lifetime is ignored', () => {
		setSystemTime(new Date('2026-01-01T00:00:00Z'));
		const value = cookieValue(createFlashCookie({ level: 'success', message: 'Old.' }, options));

		setSystemTime(new Date('2026-01-01T00:00:59Z'));
		expect(pullFlash(requestWithFlash(value), options)).toEqual({
			level: 'success',
			message: 'Old.',
		});

		setSystemTime(new Date('2026-01-01T00:01:01Z'));
		expect(pullFlash(requestWithFlash(value), options)).toBeNull();
	});

	test('truncated or forged signatures are rejected', () => {
		const value = cookieValue(createFlashCookie({ level: 'success', message: 'Ok.' }, options));

		const forged = value.slice(0, -1) + (value.endsWith('0') ? '1' : '0');

		expect(pullFlash(requestWithFlash(value.slice(0, -2)), options)).toBeNull();
		expect(pullFlash(requestWithFlash(forged), options)).toBeNull();
		expect(pullFlash(requestWithFlash(value), { ...options, secret: 'other-secret' })).toBeNull();
	});

	test('signed payloads that are not a valid flash message are ignored', () => {
		for (const payload of [
			'not json',
			'null',
			'{"level":"info"}',
			'{"level":"info","message":42}',
			'{"level":"warning","message":"Unsupported level."}',
		]) {
			expect(pullFlash(requestWithFlash(signedValue(payload)), options)).toBeNull();
		}
	});
});

test('a flash signed directly with the master secret cannot replace the purpose-bound proof', () => {
	const payload = Buffer.from('{"level":"success","message":"forged"}').toString('base64url');

	const issuedAt = Date.now();

	const signature = createHmac('sha256', options.secret)
		.update(payload + '.' + issuedAt)
		.digest('hex');

	expect(
		pullFlash(requestWithFlash(payload + '.' + issuedAt + '.' + signature), options),
	).toBeNull();
});
