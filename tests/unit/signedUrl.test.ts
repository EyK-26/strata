import { afterEach, describe, expect, test } from 'bun:test';

import { ForbiddenError } from '#core/errors/http';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import {
	absoluteTemporarySignedUrl,
	assertValidSignature,
	createValidateSignatureMiddleware,
	hasValidSignature,
	temporarySignedUrl,
} from '#core/http/signedUrl';
import { requireConfiguredSecret } from '#core/runtime/appKeyPrefix';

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

test('a link is bound to the method of its route, and HEAD counts as GET', async () => {
	const secret = 'method-bound-signing-secret';

	const middleware = createValidateSignatureMiddleware({
		secret,
		alternatePaths: ['/reset-password'],
	});

	const send = async (method: string, path: string, signedFor?: string, link = path) => {
		const signed = temporarySignedUrl(link, 60, {}, secret, { method: signedFor });

		const request = new Request(`https://app.test${path}${signed.slice(link.length)}`, { method });

		return middleware(request, async () => new Response('ok')).then(
			(response) => (response as Response).status,
			() => 403,
		);
	};

	expect(await send('GET', '/files/1')).toBe(200);
	expect(await send('HEAD', '/files/1')).toBe(200);
	expect(await send('GET', '/files/1', 'HEAD')).toBe(200);
	expect(await send('DELETE', '/files/1')).toBe(403);
	expect(await send('POST', '/files/1')).toBe(403);
	expect(await send('DELETE', '/files/1', 'DELETE')).toBe(200);
	expect(await send('GET', '/files/1', 'DELETE')).toBe(403);
	// A form posts to the GET link of a page the route names.
	expect(await send('POST', '/reset-password')).toBe(200);
	expect(await send('POST', '/api/reset', undefined, '/reset-password')).toBe(200);
	expect(await send('POST', '/api/reset')).toBe(403);
});

test('a form post runs a signed link as the method it names', async () => {
	const secret = 'method-bound-signing-secret';

	const middleware = createValidateSignatureMiddleware({ secret });

	const link = temporarySignedUrl('/files/1', 60, {}, secret, { method: 'DELETE' });

	const response = await runWithRequestMeta(
		{ requestId: 'form', formMethod: 'DELETE', ipAddress: null, userAgent: null },
		() =>
			middleware(
				new Request(`https://app.test${link}&_method=DELETE`, { method: 'POST' }),
				async () => new Response('ok'),
			),
	);

	expect((response as Response).status).toBe(200);
});

test('a signed query sets no reserved key and no missing value', () => {
	const sign = (query: Record<string, unknown>) => () =>
		temporarySignedUrl('/files/1', 60, query as Record<string, string>, 'query-signing-secret');

	for (const key of ['expires', 'signature', '_method']) {
		expect(sign({ [key]: 'x' })).toThrow(`A signed URL sets "${key}" itself`);
	}

	for (const value of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, {}]) {
		expect(sign({ page: value })).toThrow('Signed URL query "page" needs');
	}

	expect(sign({ page: 2, q: '' })).not.toThrow();
});

test('a listed page takes its parameters from the request, so it opens no other record', async () => {
	const secret = 'listed-path-signing-secret';

	const middleware = createValidateSignatureMiddleware({
		secret,
		alternatePaths: ['/accept/:id'],
	});

	const link = temporarySignedUrl('/accept/7', 60, {}, secret);

	const post = (id: string | undefined) => {
		const request = new Request(`https://app.test/accept/${id}${link.slice('/accept/7'.length)}`, {
			method: 'POST',
		});

		return middleware(
			Object.assign(request, { params: id === undefined ? {} : { id } }),
			async () => new Response('ok'),
		).then(
			(response) => (response as Response).status,
			() => 403,
		);
	};

	expect(await post('7')).toBe(200);
	expect(await post('8')).toBe(403);
	// A route without the parameter the listed page names accepts no link of it.
	expect(await post(undefined)).toBe(403);
});
