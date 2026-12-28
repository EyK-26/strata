import { describe, expect, test } from 'bun:test';

import { requestPrefersJson } from '#core/http/contentNegotiation';
import { runWithRequestMeta } from '#core/http/requestMetaContext';

for (const headers of [
	new Headers({ Accept: 'text/html' }),
	new Headers({ Accept: 'application/json' }),
]) {
	test('invalid native request URL metadata uses a safe JSON error fallback', () => {
		const request = new Request('http://example.test/form', { headers });

		Object.defineProperty(request, 'url', { value: '/form' });
		expect(requestPrefersJson(request)).toBe(true);
	});
}

describe('requestPrefersJson', () => {
	test('treats API paths as JSON by default', () => {
		const request = new Request('http://example.test/api/v1/organizations');

		expect(requestPrefersJson(request)).toBe(true);
	});

	test('treats HTML accept headers as non-JSON', () => {
		const request = new Request('http://example.test/organizations', {
			headers: { accept: 'text/html' },
		});

		expect(requestPrefersJson(request)).toBe(false);
	});

	test('API paths stay JSON even when Accept is HTML', () => {
		const request = new Request('http://example.test/api/apply/me', {
			headers: { accept: 'text/html' },
		});

		expect(requestPrefersJson(request)).toBe(true);
	});

	test('API paths stay JSON when an HX-Request header is sent', () => {
		const request = new Request('http://example.test/api/v1/organizations', {
			headers: { 'HX-Request': 'true' },
		});

		expect(requestPrefersJson(request)).toBe(true);
	});

	test('the surface of the matched route decides ahead of the path', async () => {
		const request = (path: string, headers: Record<string, string> = {}) =>
			new Request(`http://example.test${path}`, { headers });

		const on = (errorFormat: 'json' | 'web', visited: Request) =>
			runWithRequestMeta({ ipAddress: null, userAgent: null, errorFormat }, () =>
				requestPrefersJson(visited),
			);

		expect(on('json', request('/hooks', { accept: 'text/html' }))).toBe(true);
		expect(on('web', request('/api/pages', { accept: 'text/html' }))).toBe(false);
		expect(on('web', request('/api/pages'))).toBe(false);
		expect(on('web', request('/api/pages', { accept: 'application/json' }))).toBe(true);
	});

	test('defaults to JSON when request is missing', () => {
		expect(requestPrefersJson()).toBe(true);
	});

	test('treats JSON accept headers as JSON', () => {
		const request = new Request('http://example.test/organizations', {
			headers: { accept: 'application/json' },
		});

		expect(requestPrefersJson(request)).toBe(true);
	});

	test('treats form submissions as non-JSON', () => {
		const urlEncoded = new Request('http://example.test/organizations', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
		});

		const multipart = new Request('http://example.test/organizations', {
			method: 'POST',
			headers: { 'content-type': 'multipart/form-data; boundary=abc' },
		});

		expect(requestPrefersJson(urlEncoded)).toBe(false);
		expect(requestPrefersJson(multipart)).toBe(false);
	});

	test('treats non-API HTML routes as non-JSON by default', () => {
		const request = new Request('http://example.test/organizations');

		expect(requestPrefersJson(request)).toBe(false);
	});
});
