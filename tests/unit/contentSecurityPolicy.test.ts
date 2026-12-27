import { afterEach, describe, expect, test } from 'bun:test';

import {
	resolveHtmlContentSecurityPolicy,
	strictApiContentSecurityPolicy,
} from '#core/http/contentSecurityPolicy';
import { currentRequestMeta, runWithRequestMeta } from '#core/http/requestMetaContext';
import { createSecurityHeadersMiddleware } from '#core/http/securityHeadersMiddleware';
import { setLanguages } from '#core/language/language';

describe('resolveHtmlContentSecurityPolicy', () => {
	test('uses page CSP for React HTML', () => {
		const policy = resolveHtmlContentSecurityPolicy({ frontendMode: 'react' });

		expect(policy).toContain("style-src 'self'");
		expect(policy.split('; ').find((directive) => directive.startsWith('style-src '))).toBe(
			"style-src 'self'",
		);
		expect(policy).not.toContain('https://unpkg.com');
		expect(policy).toContain(
			'frame-src https://www.youtube.com https://www.youtube-nocookie.com https://player.vimeo.com',
		);
		expect(policy).toContain("media-src 'self' https:");
		expect(policy).toContain("img-src 'self' data: https:");
		expect(policy).not.toContain("'unsafe-inline'");
	});

	test('apps can extend the page baseline with one extra script host', () => {
		const policy = resolveHtmlContentSecurityPolicy({
			frontendMode: 'react',
			directives: { 'script-src': 'https://cdn.jsdelivr.net' },
		});

		expect(policy).toContain("script-src 'self' https://cdn.jsdelivr.net");
		expect(policy).toContain('frame-src https://www.youtube.com');
	});

	test('createSecurityHeadersMiddleware accepts a directives override', async () => {
		const middleware = createSecurityHeadersMiddleware({
			frontendMode: 'react',
			directives: { 'script-src': ['https://cdn.example.com'] },
		});

		const response = await middleware(
			new Request('http://example.test/learn'),
			async () =>
				new Response('<html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
		);

		const policy = response.headers.get('content-security-policy') ?? '';

		expect(policy).toContain('https://cdn.example.com');
		expect(policy).not.toContain('https://unpkg.com');
		expect(policy).toMatch(/'nonce-[^']+'/);
		expect(policy).not.toContain("'unsafe-inline'");
	});

	test('page CSP supports explicit request nonces', () => {
		const policy = resolveHtmlContentSecurityPolicy({
			frontendMode: 'react',
			nonce: 'owned-nonce',
		});

		expect(policy).toContain("script-src 'self' 'nonce-owned-nonce'");
		expect(policy).toContain("style-src 'self' 'nonce-owned-nonce'");
		expect(policy).not.toContain('sha256-');
		expect(policy).not.toContain('https://unpkg.com');
	});
});

test('an API response gets the strict policy even where pages are React', async () => {
	const middleware = createSecurityHeadersMiddleware({ frontendMode: 'react' });

	// The native JSON reply alone takes the prepared headers; one more header takes the other path.
	for (const headers of [undefined, { 'x-owned': '1' }]) {
		const response = await middleware(new Request('http://example.test/api'), async () =>
			Response.json({ ok: true }, headers ? { headers } : undefined),
		);

		expect(response.headers.get('content-security-policy')).toBe(strictApiContentSecurityPolicy());
	}
});

test("security headers retain the owner's CSP and production policy across caller and environment mutation", async () => {
	const directives = { 'script-src': ['https://a-cdn.test'] };

	const options = { frontendMode: 'react' as const, production: true, directives };

	const a = createSecurityHeadersMiddleware(options);

	const b = createSecurityHeadersMiddleware({
		frontendMode: 'react',
		production: false,
		csp: 'default-src https://b.test',
	});

	const saved = {
		FRONTEND_MODE: process.env.FRONTEND_MODE,
		APP_ENV: process.env.APP_ENV,
		NODE_ENV: process.env.NODE_ENV,
	};

	try {
		options.production = false;
		directives['script-src'].push('https://mutated.test');
		process.env.FRONTEND_MODE = 'api';
		process.env.APP_ENV = 'local';
		process.env.NODE_ENV = 'production';
		const render = async () =>
			new Response('<p>ok</p>', { headers: { 'content-type': 'text/html' } });

		const first = await a(new Request('https://a.test'), render);

		const second = await b(new Request('https://b.test'), render);

		expect(first.headers.get('strict-transport-security')).toBe(
			'max-age=31536000; includeSubDomains',
		);
		expect(second.headers.get('strict-transport-security')).toBeNull();
		expect(first.headers.get('content-security-policy')).toContain('https://a-cdn.test');
		expect(first.headers.get('content-security-policy')).not.toContain('mutated.test');
		expect(first.headers.get('content-security-policy')).toContain("style-src 'self' 'nonce-");
		expect(first.headers.get('content-security-policy')).not.toContain('sha256-');
		expect(second.headers.get('content-security-policy')).toBe('default-src https://b.test');
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	}
});

test('explicit CSP directives preserve removal, nonce, and alias restrictions', () => {
	const custom = resolveHtmlContentSecurityPolicy({
		frontendMode: 'react',
		directives: {
			'script-src': ['https://a.test https://b.test', 'https://a.test'],
			'frame-ancestors': false,
			sandbox: '',
		},
	});

	expect(custom).toContain("script-src 'self' https://a.test https://b.test");
	expect(custom).not.toContain('frame-ancestors');
	expect(custom).toContain('sandbox');
	expect(resolveHtmlContentSecurityPolicy({ csp: 'default-src https://override.test' })).toBe(
		'default-src https://override.test',
	);
});

test('what sets a cookie or needs sign-in is private unless the response already says so', async () => {
	const middleware = createSecurityHeadersMiddleware();

	const cacheControl = async (headers: Record<string, string>, privateResponse = false) => {
		const request = new Request('https://app.test/');

		const response = await middleware(request, async () => {
			const { presentation } = currentRequestMeta();

			if (presentation) {
				presentation.privateResponse = privateResponse;
			}

			return new Response('{}', {
				headers: { 'content-type': 'application/json;charset=utf-8', ...headers },
			});
		});

		return response.headers.get('cache-control');
	};

	const cookie = { 'set-cookie': 'a=1' };

	expect(await cacheControl(cookie)).toBe('private, no-store');
	expect(await cacheControl({ ...cookie, 'cache-control': 'public, max-age=60' })).toBe(
		'private, no-store',
	);
	expect(await cacheControl({ ...cookie, 'cache-control': 'private, max-age=60' })).toBe(
		'private, max-age=60',
	);
	expect(await cacheControl({ ...cookie, 'cache-control': 'no-store' })).toBe('no-store');
	expect(await cacheControl({}, true)).toBe('private, no-store');
	expect(await cacheControl({ 'cache-control': 'max-age=5' }, true)).toBe('max-age=5');
	expect(await cacheControl({})).toBeNull();
});

describe('Vary where the request decides the language', () => {
	const german = { tag: 'de', messages: {} };

	afterEach(() => setLanguages());

	const vary = async (response: Response, meta: { scim?: boolean } = {}) => {
		const middleware = createSecurityHeadersMiddleware({ frontendMode: 'react' });

		const request = new Request('http://example.test/');

		const result = await runWithRequestMeta({ ipAddress: null, userAgent: null, ...meta }, () =>
			middleware(request, async () => response),
		);

		return result.headers.get('vary') ?? '';
	};

	const answers = () => [
		Response.json({ ok: true }),
		Response.json({ ok: true }, { headers: { vary: 'Accept-Language' } }),
		new Response('{}', { headers: { 'content-type': 'application/problem+json' } }),
		new Response('<p></p>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
		...[
			'text/plain; charset=utf-8',
			'text/csv',
			'text/calendar',
			'text/event-stream',
			'application/rss+xml',
			'application/xml',
			'application/xhtml+xml',
			'application/x-ndjson',
		].map((type) => new Response('a', { headers: { 'content-type': type } })),
		new Response(null, { status: 303, headers: { location: '/' } }),
		new Response(null, { status: 304 }),
	];

	test('names the headers on every text and body-less answer, once', async () => {
		setLanguages({ files: [german], vary: ['Accept-Language', 'Cookie'] });

		for (const response of answers()) {
			const fields = (await vary(response)).split(', ').filter(Boolean);

			expect(fields.filter((field) => field === 'Accept-Language')).toHaveLength(1);
			expect(fields.filter((field) => field === 'Cookie')).toHaveLength(1);
		}
	});

	test('leaves other content, SCIM and a fixed language alone', async () => {
		setLanguages({ files: [german], vary: ['Accept-Language'] });

		for (const type of ['image/png', 'text/css', 'text/javascript; charset=utf-8']) {
			expect(await vary(new Response('a', { headers: { 'content-type': type } }))).toBe('');
		}

		expect(await vary(Response.json({}), { scim: true })).toBe('');

		setLanguages({ files: [german], fixed: german, vary: [] });

		expect(await vary(Response.json({}))).toBe('');
		setLanguages();
		expect(await vary(Response.json({}))).toBe('');
	});
});
