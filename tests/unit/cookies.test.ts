import { describe, expect, test } from 'bun:test';

import { readRequestCookie } from '#core/http/cookies';

describe('readRequestCookie', () => {
	test('malformed percent encoding is an absent cookie while unrelated valid cookies remain readable', () => {
		for (const value of ['%', '%E0%A4', '%GG']) {
			const request = new Request('http://example.test', {
				headers: { cookie: `session=${value}; valid=hello%20world` },
			});

			expect(readRequestCookie(request, 'session')).toBeNull();
			expect(readRequestCookie(request, 'valid')).toBe('hello world');
		}
	});

	test('reads from cookie header', () => {
		const request = new Request('http://example.test/', {
			headers: { cookie: 'session=abc123; other=1' },
		});

		expect(readRequestCookie(request, 'session')).toBe('abc123');
		expect(readRequestCookie(request, 'missing')).toBeNull();
	});

	test('a routed request reads the values that any other request reads', async () => {
		const read = (request: Request) => ({
			session: readRequestCookie(request, 'session'),
			valid: readRequestCookie(request, 'valid'),
		});

		using server = Bun.serve({
			port: 0,
			routes: { '/': (request) => Response.json(read(request)) },
		});

		for (const session of ['first; session=second', 'a%20b', '%E0%A4', '"quoted"', 'a=b', '']) {
			const headers = { cookie: `session=${session}; valid=hello%20world` };

			const routed = await fetch(String(server.url), { headers });

			expect(await routed.json()).toEqual(read(new Request(String(server.url), { headers })));
		}
	});
});
