import { describe, expect, test } from 'bun:test';

import {
	loginRedirectLocation,
	safeInternalRedirectPath,
	sanitizeInternalPath,
} from '@getstrata/core/http/safeInternalPath';
import { redirectResponse } from '@getstrata/core/view';

describe('sanitizeInternalPath', () => {
	test('keeps same-origin paths and query strings', () => {
		expect(sanitizeInternalPath('/forum?page=2')).toBe('/forum?page=2');
		expect(sanitizeInternalPath('/login')).toBe('/login');
	});

	test('rejects protocol-relative, scheme, and backslash targets', () => {
		expect(sanitizeInternalPath('//evil.test/phish')).toBe('/');
		expect(sanitizeInternalPath('/https://evil.test')).toBe('/');
		expect(sanitizeInternalPath('/ok\\evil')).toBe('/');
		expect(sanitizeInternalPath('https://evil.test')).toBe('/');
	});
});

describe('loginRedirectLocation', () => {
	test('preserves pathname and search', () => {
		const request = new Request('http://example.test/forum?page=2');

		expect(safeInternalRedirectPath(request)).toBe('/forum?page=2');
		expect(loginRedirectLocation(request)).toBe('/login?redirect=%2Fforum%3Fpage%3D2');
	});
});

describe('redirect parsing boundaries', () => {
	test('rejects URL-parser control characters, including nested redirect targets', () => {
		for (const control of ['\t', '\n', '\r']) {
			const target = `/${control}/evil.test/path`;

			expect(new URL(target, 'https://shop.test').origin).toBe('https://evil.test');
			expect(sanitizeInternalPath(target, '/account')).toBe('/account');
			const location = redirectResponse(target).headers.get('location');

			expect(location).toBe('/');
			expect(new URL(location ?? '', 'https://shop.test').origin).toBe('https://shop.test');
			const nested = sanitizeInternalPath(`/login?redirect=${encodeURIComponent(target)}`);

			expect(new URL(nested, 'https://shop.test').searchParams.get('redirect')).toBe('/');
		}
	});

	test('preserves repeated filters and sanitizes every repeated redirect', () => {
		const path = sanitizeInternalPath(
			'/orders?status=pending&status=paid&next=%2Faccount&next=%2F%2Fevil.test',
		);

		const url = new URL(path, 'https://shop.test');

		expect(url.searchParams.getAll('status')).toEqual(['pending', 'paid']);
		expect(url.searchParams.getAll('next')).toEqual(['/account', '/']);
	});
});

describe('fragment handling', () => {
	test('keeps the fragment, which a browser scrolls to and sends nowhere', () => {
		expect(sanitizeInternalPath('/orders?page=2#summary')).toBe('/orders?page=2#summary');
		expect(sanitizeInternalPath('/orders#summary?page=2')).toBe('/orders#summary?page=2');
		expect(redirectResponse('/posts/7#comment-5').headers.get('location')).toBe(
			'/posts/7#comment-5',
		);
		expect(sanitizeInternalPath('/orders#')).toBe('/orders');
		expect(sanitizeInternalPath('/orders#café crème')).toBe('/orders#caf%C3%A9%20cr%C3%A8me');
	});

	test.each([
		['a tab', '/a#x\ty'],
		['a line feed', '/a#x\ny'],
		['a carriage return', '/a#x\r\nSet-Cookie: a=b'],
		['a relative path', 'a#x'],
		['a protocol-relative target', '//evil.test#x'],
		['a backslash', '/a#\\evil.test'],
		['a scheme separator', '/a#https://evil.test'],
		['a colon and slash', '/a#x:/evil.test'],
		['a colon and backslash', '/a#x:\\evil.test'],
		['an encoded protocol-relative target', '/%2Fevil.test#x'],
		['an encoded backslash', '/a#%5Cevil.test'],
		['an encoded scheme', '/a#http%3Aevil.test'],
		['an encoding that does not decode', '/a#%E0%A4%A'],
	])('still rejects %s beside a fragment', (_case, target) => {
		expect(sanitizeInternalPath(target, '/fallback')).toBe('/fallback');
	});
});
