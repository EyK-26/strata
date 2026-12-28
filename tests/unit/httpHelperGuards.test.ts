import { describe, expect, test } from 'bun:test';

import { BadRequestError } from '#core/errors/http';
import { resolveHtmlContentSecurityPolicy } from '#core/http/contentSecurityPolicy';
import { applyConditionalGet } from '#core/http/etag';
import { validateUploadFile } from '#core/http/parseMultipartUpload';
import { sanitizeInternalPath } from '#core/http/safeInternalPath';
import { bindRecord } from '#core/http/securedRouteModelBinding';
import { redirectResponse } from '#core/view/htmlResponse';

import { byId } from '../helpers/recordFinders';

describe('pageContentSecurityPolicy', () => {
	test('serializes the page baseline without inline allowances', () => {
		expect(resolveHtmlContentSecurityPolicy({ frontendMode: 'react' })).toBe(
			"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
				"img-src 'self' data: https:; font-src 'self'; media-src 'self' https:; " +
				'frame-src https://www.youtube.com https://www.youtube-nocookie.com https://player.vimeo.com; ' +
				"form-action 'self'; frame-ancestors 'none'; base-uri 'self'",
		);
	});

	test('adds the request nonce to script and style sources', () => {
		const policy = resolveHtmlContentSecurityPolicy({ frontendMode: 'react', nonce: 'abc123' });

		expect(policy).toContain("script-src 'self' 'nonce-abc123'");
		expect(policy).toContain("style-src 'self' 'nonce-abc123'");
		expect(policy).toContain("form-action 'self'");
		expect(policy).not.toContain("'unsafe-inline'");
	});
});

describe('applyConditionalGet policy guard', () => {
	test('rejects a non-boolean explicit ETag policy', () => {
		expect(() =>
			applyConditionalGet(
				new Request('http://example.test/widgets/1'),
				new Response('{}'),
				'W/"abc"',
				{ etagEnabled: 'true' } as never,
			),
		).toThrow(new TypeError('Conditional GET requires a boolean ETag policy.'));
	});
});

describe('validateUploadFile guards', () => {
	const file = new File(['hello'], 'hello.txt', { type: 'text/plain' });

	for (const maxBytes of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
		test(`rejects an invalid upload limit (${maxBytes})`, async () => {
			await expect(
				validateUploadFile(file, 'file', { maxBytes, allowUnknownMime: false }),
			).rejects.toThrow(new RangeError('Upload limit must be a positive safe integer.'));
		});
	}

	test('reports a missing upload field when the value is not a File', async () => {
		const error = await validateUploadFile('hello' as never, 'avatar').catch(
			(caught: unknown) => caught,
		);

		expect(error).toBeInstanceOf(BadRequestError);
		expect((error as BadRequestError).message).toBe('Missing upload field "avatar".');
	});
});

describe('sanitizeInternalPath nested queries', () => {
	test('drops non-redirect query values that carry a scheme-relative external target', () => {
		expect(sanitizeInternalPath('/search?q=books&ref=javascript%3A%2F%2Fevil&page=2')).toBe(
			'/search?q=books&page=2',
		);
	});
});

describe('bindRecord ports', () => {
	const resolver = async () => ({ id: 1 });

	const handler = () => new Response('ok');

	const authorization = { resource: 'widgets', action: 'view' as const };

	const message = 'Secured model binding requires explicit auth, authorization and ETag policy.';

	const valid = {
		auth: { resolve: async () => null },
		authorize: () => undefined,
		etagEnabled: false,
	};

	for (const [name, ports] of [
		['missing ports', undefined],
		['missing auth resolver', { ...valid, auth: {} }],
		['missing authorizer', { ...valid, authorize: undefined }],
		['non-boolean ETag policy', { ...valid, etagEnabled: 'false' }],
	] as const) {
		test(`rejects ${name}`, () => {
			expect(() =>
				bindRecord({ param: 'id', find: byId(resolver), authorization }, handler, ports as never),
			).toThrow(new TypeError(message));
		});
	}
});

describe('redirectResponse', () => {
	for (const location of ['https://evil.example/', '//evil.example/', 'relative/path']) {
		test(`refuses non-internal location ${location}`, () => {
			expect(() => redirectResponse(location)).toThrow(
				'Redirect location must be an internal path.',
			);
		});
	}

	test('redirects to internal paths', () => {
		const response = redirectResponse('/dashboard', 303);

		expect(response.status).toBe(303);
		expect(response.headers.get('location')).toBe('/dashboard');
	});
});
