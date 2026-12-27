import { describe, expect, test } from 'bun:test';

import { type ClientHost, cookieJar, createClient } from '../../../src/bootstrap/testing/client';

function host(seen: Request[]): ClientHost {
	return {
		origin: 'http://test.local',
		csrf: { secret: 'a-csrf-secret-of-sufficient-length', cookieName: 'csrf', production: false },
		url: (name, params) => `/named/${name}/${params?.id ?? ''}`,
		mark: () => 0,
		formErrors: () => undefined,
		errorsSince: async () => ['Error: broken'],
		async dispatch(request) {
			seen.push(request);

			return new Response('ok', {
				status: request.url.endsWith('broken') ? 500 : 200,
				headers: { etag: '"v1"', 'set-cookie': 'seen=yes; Path=/' },
			});
		},
	};
}

describe('the test client', () => {
	test('asks as a browser outside the API, and names the page a form is posted from', async () => {
		const seen: Request[] = [];

		const client = createClient(
			() => ({
				...host(seen),
				async dispatch(request) {
					seen.push(request);

					return new Response('', {
						headers: request.url.endsWith('/create') ? { 'content-type': 'text/html' } : {},
					});
				},
			}),
			'guest',
			async () => undefined,
		);

		await client.calls.get('/api/v1/things');
		await client.calls.get('/api/health');
		await client.calls.post('/things', new URLSearchParams());
		await client.calls.get('/things/create');
		await client.calls.post('/things', new URLSearchParams());
		await client.calls.post(
			'/things',
			{},
			{ headers: { accept: 'application/json', referer: 'x' } },
		);
		client.reset();
		await client.calls.post('/things', {});

		expect(seen.map((request) => request.headers.get('accept'))).toEqual([
			'application/json',
			'application/json',
			'text/html',
			'text/html',
			'text/html',
			'application/json',
			'text/html',
		]);
		expect(seen.map((request) => request.headers.get('referer'))).toEqual([
			null,
			null,
			'http://test.local/',
			null,
			'http://test.local/things/create',
			'x',
			'http://test.local/',
		]);
	});

	test('{ form: values } is sent as a browser posts a form', async () => {
		const seen: Request[] = [];

		const client = createClient(
			() => host(seen),
			'guest',
			async () => undefined,
		);

		await client.calls.post('/things', {
			form: { name: 'a b', on: true, off: false, none: null, gone: undefined, meta: [1], n: 0 },
		});
		await client.calls.patch('/things', { form: {} });
		// A body with more than `form`, or with a `form` that holds no fields, stays JSON.
		await client.calls.post('/things', { form: {}, other: 1 });
		await client.calls.post('/things', { form: 'contact' });
		await client.calls.post('/things', null);

		expect(seen[0]?.headers.get('content-type')).toContain('application/x-www-form-urlencoded');
		expect(await seen[0]?.text()).toBe('name=a+b&on=true&meta=%5B1%5D&n=0');
		expect(await seen[1]?.text()).toBe('');
		expect(await Promise.all(seen.slice(2).map((request) => request.text()))).toEqual([
			'{"form":{},"other":1}',
			'{"form":"contact"}',
			'null',
		]);
	});

	test('cookies, CSRF, routes by name, queries, hosts and conditional writes', async () => {
		const seen: Request[] = [];

		const client = createClient(
			() => host(seen),
			'guest',
			async () => undefined,
		);

		const shown = await client.calls.get(['things.show', { id: 4 }], { query: { page: 2 } });

		await client.calls.put('/things', { a: 1 }, { match: shown });
		await client.calls.patch('/things', new URLSearchParams({ a: '1' }));
		await client.calls.delete('/things', {
			headers: { host: 'acme.test.local', 'x-csrf-token': 'mine', origin: 'http://elsewhere' },
		});

		expect(seen.map((request) => request.url)).toEqual([
			'http://test.local/named/things.show/4?page=2',
			'http://test.local/things',
			'http://test.local/things',
			'http://acme.test.local/things',
		]);
		const [, put, patch, remove] = seen;

		expect(put?.headers.get('if-match')).toBe('"v1"');
		expect(put?.headers.get('content-type')).toBe('application/json');
		expect(put?.headers.get('origin')).toBe('http://test.local');
		expect(put?.headers.get('cookie')).toContain('seen=yes');
		expect(put?.headers.get('x-csrf-token')).toBeTruthy();
		expect(patch?.headers.get('content-type')).toContain('application/x-www-form-urlencoded');
		expect(remove?.headers.get('x-csrf-token')).toBe('mine');
		expect(remove?.headers.get('origin')).toBe('http://elsewhere');
		expect((await client.calls.get('/broken')).status).toBe(500);

		client.reset();
		await client.calls.get('/things');
		expect(seen.at(-1)?.headers.get('cookie')).toBeNull();
	});

	test("a cookie header joins the client's cookies instead of replacing the session", async () => {
		const seen: Request[] = [];

		const client = createClient(
			() => host(seen),
			'user 1',
			async () => ({ cookie: 'session=signed; Path=/' }),
		);

		await client.calls.get('/things', { headers: { cookie: 'cart=abc; theme="a=b"' } });
		await client.calls.post('/things', {}, { headers: { cookie: 'seen=given; csrf=mine%3D' } });

		expect(seen[0]?.headers.get('cookie')).toBe('session=signed; cart=abc; theme="a=b"');
		const posted = seen[1]?.headers.get('cookie')?.split('; ');

		expect(posted).toContain('session=signed');
		expect(posted).toContain('seen=given');
		expect(posted).not.toContain('seen=yes');
		expect(seen[1]?.headers.get('x-csrf-token')).toBe('mine=');
		// The header counts for its own request only.
		await client.calls.get('/things');
		expect(seen[2]?.headers.get('cookie')).toBe('session=signed; seen=yes');
	});

	test('a bearer token needs no CSRF and a response without an ETag cannot be matched', async () => {
		const seen: Request[] = [];

		const client = createClient(
			() => ({
				...host(seen),
				async dispatch(request) {
					seen.push(request);

					return new Response();
				},
			}),
			'user 1',
			async () => ({ bearer: 'token-1' }),
		);

		const plain = await client.calls.post('/things', 'raw');

		expect(seen[0]?.headers.get('authorization')).toBe('Bearer token-1');
		expect(seen[0]?.headers.has('x-csrf-token')).toBe(false);
		await expect(client.calls.put('/things', {}, { match: plain })).rejects.toThrow('ETag');
	});

	test('the jar keeps cookies by path and drops expired ones', () => {
		const jar = cookieJar();

		jar.accept(['a=1; Path=/', 'b=2; Path=/admin', 'broken', 'c=3; Max-Age=60']);
		expect(jar.header('/')).toBe('a=1; c=3');
		expect(jar.header('/admin/users')).toBe('a=1; b=2; c=3');
		jar.accept(['a=; Max-Age=0', 'c=; Expires=Thu, 01 Jan 1970 00:00:00 GMT']);
		expect(jar.header('/')).toBe('');
		expect(jar.get('b')).toBe('2');
	});
});
