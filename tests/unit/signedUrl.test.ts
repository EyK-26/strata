import { afterEach, describe, expect, test } from 'bun:test';

import { ForbiddenError } from '@getstrata/core/errors/http';
import {
	absoluteTemporarySignedUrl,
	assertValidSignature,
	createValidateSignatureMiddleware,
	hasValidSignature,
	temporarySignedUrl,
} from '@getstrata/core/http/signedUrl';
import { requireConfiguredSecret } from '@getstrata/core/runtime/appKeyPrefix';

import { restoreEnvVar } from '../helpers/restoreEnv';

const previousSecret = process.env.SIGNED_URL_SECRET;

afterEach(() => {
	restoreEnvVar('SIGNED_URL_SECRET', previousSecret);
});

describe('signed URLs', () => {
	test('temporarySignedUrl includes expiry and a valid HMAC', () => {
		process.env.SIGNED_URL_SECRET = 'test-signed-url-secret';
		const url = temporarySignedUrl(
			'/attachments/9/download',
			120,
			{ preview: '1' },
			requireConfiguredSecret(
				['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
				'signed-url-secret',
				process.env,
			),
		);

		expect(url.startsWith('/attachments/9/download?')).toBe(true);
		expect(url).toContain('expires=');
		expect(url).toContain('signature=');
		expect(
			hasValidSignature(
				`http://example.test${url}`,
				requireConfiguredSecret(
					['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
					'signed-url-secret',
					process.env,
				),
			),
		).toBe(true);
	});

	test('an account completion route accepts its declared browser link', async () => {
		const secret = 'fixture-account-signed-secret';

		const validate = createValidateSignatureMiddleware({
			secret,
			alternatePaths: ['/reset-password'],
		});

		const signed = new URL(
			temporarySignedUrl('/reset-password', 60, { token: 'fixture' }, secret),
			'http://example.test',
		);

		const other = new URL(
			temporarySignedUrl('/email/verify', 60, { token: 'fixture' }, secret),
			'http://example.test',
		);

		const request = (url: URL) =>
			new Request(`http://example.test/api/v1/auth/reset-password${url.search}`);

		const complete = async () => new Response(null, { status: 204 });

		expect((await validate(request(signed), complete)).status).toBe(204);
		await expect(validate(request(other), complete)).rejects.toThrow(ForbiddenError);
	});

	test('removing the signed expiry invalidates the URL', () => {
		const secret = 'test-signed-url-secret';

		const url = new URL(
			temporarySignedUrl('/verify-email', 60, { id: 4 }, secret),
			'http://example.test',
		);

		expect(hasValidSignature(url.href, secret)).toBe(true);
		url.searchParams.delete('expires');
		expect(hasValidSignature(url.href, secret)).toBe(false);
	});

	test('rejects tampered query params and expired links', () => {
		process.env.SIGNED_URL_SECRET = 'test-signed-url-secret';
		const url = temporarySignedUrl(
			'/reset-password',
			60,
			{ email: 'a@strata.test' },
			requireConfiguredSecret(
				['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
				'signed-url-secret',
				process.env,
			),
		);

		const tampered = url.replace('email=a%40strata.test', 'email=b%40strata.test');

		expect(
			hasValidSignature(
				`http://example.test${tampered}`,
				requireConfiguredSecret(
					['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
					'signed-url-secret',
					process.env,
				),
			),
		).toBe(false);

		const expired = new URL(
			`http://example.test${temporarySignedUrl('/reset-password', 60, {}, requireConfiguredSecret(['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'], 'signed-url-secret', process.env))}`,
		);

		expired.searchParams.set('expires', String(Math.floor(Date.now() / 1000) - 10));
		expect(
			hasValidSignature(
				expired,
				requireConfiguredSecret(
					['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
					'signed-url-secret',
					process.env,
				),
			),
		).toBe(false);
	});

	test('assertValidSignature throws ForbiddenError', () => {
		expect(() =>
			assertValidSignature(
				'http://example.test/reset-password',
				requireConfiguredSecret(
					['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
					'signed-url-secret',
					process.env,
				),
			),
		).toThrow(ForbiddenError);
	});

	test('absoluteTemporarySignedUrl prefixes APP_URL', () => {
		process.env.SIGNED_URL_SECRET = 'test-signed-url-secret';
		const absolute = absoluteTemporarySignedUrl(
			'/login',
			30,
			{},
			'https://strata.test',
			requireConfiguredSecret(
				['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
				'signed-url-secret',
				process.env,
			),
		);

		expect(absolute.startsWith('https://strata.test/login?')).toBe(true);
		expect(
			hasValidSignature(
				absolute,
				requireConfiguredSecret(
					['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
					'signed-url-secret',
					process.env,
				),
			),
		).toBe(true);
	});

	test('rejects protocol-relative paths', () => {
		expect(() =>
			temporarySignedUrl(
				'//evil.test/phish',
				60,
				{},
				requireConfiguredSecret(
					['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
					'signed-url-secret',
					process.env,
				),
			),
		).toThrow('same-origin');
	});

	test('createValidateSignatureMiddleware rejects unsigned and expired links', async () => {
		process.env.SIGNED_URL_SECRET = 'test-signed-url-secret';
		const middleware = createValidateSignatureMiddleware({
			secret: requireConfiguredSecret(
				['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
				'signed-url-secret',
				process.env,
			),
		});

		await expect(
			middleware(new Request('http://example.test/reset-password'), async () => new Response('ok')),
		).rejects.toThrow(ForbiddenError);

		const valid = new Request(
			`http://example.test${temporarySignedUrl('/reset-password', 60, { email: 'a@strata.test' }, requireConfiguredSecret(['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'], 'signed-url-secret', process.env))}`,
		);

		const response = await middleware(valid, async () => new Response('ok'));

		expect(response.status).toBe(200);
	});

	test('an empty or blank key is refused, not used to sign', async () => {
		for (const key of ['', '   ']) {
			expect(() => temporarySignedUrl('/download', 60, {}, key)).toThrow(
				'Explicit signed URL secret is required.',
			);
			expect(() =>
				hasValidSignature('http://example.test/download?expires=9999999999&signature=x', key),
			).toThrow('Explicit signed URL secret is required.');
			expect(() => createValidateSignatureMiddleware({ secret: key })).toThrow(
				'Explicit signed URL secret is required.',
			);
		}
	});
});
