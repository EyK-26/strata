import { expect, test } from 'bun:test';

import { httpClient } from '@getstrata/core/http/client';

test('immutable client binds headers to an origin and retries only safe reads', async () => {
	let hits = 0;

	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			hits++;

			if (hits <= 1 || request.url.endsWith('/busy')) {
				return new Response('busy', { status: 503 });
			}

			if (request.url.endsWith('/wait')) {
				return new Response(null, { status: 503, headers: { 'retry-after': '10' } });
			}

			if (request.url.endsWith('/redirect')) {
				return Response.redirect('https://example.net/');
			}

			return Response.json([
				request.method,
				request.headers.get('x-example'),
				await request.text(),
			]);
		},
	});

	try {
		const origin = server.url.origin;

		expect(() => httpClient('ftp://example.com')).toThrow();
		expect(() => httpClient(origin + '/path')).toThrow();
		expect(() => httpClient(origin, { timeoutMs: 0 })).toThrow();
		const api = httpClient(origin, { allowHttp: true, allowPrivate: true });

		const branch = api.withHeaders({ 'X-Example': 'yes' }).retry(2);

		expect(() => api.withHeaders({ host: 'example.net' })).toThrow();
		expect(() => api.retry(4)).toThrow();
		await expect(branch.get('//example.net')).rejects.toThrow('same-origin');
		await expect(httpClient(origin).get('/')).rejects.toThrow('HTTPS');
		await expect(branch.get('/', AbortSignal.abort(new Error('stop')))).rejects.toThrow('stop');
		expect(hits).toBe(0);
		expect(await (await branch.get('/')).json()).toEqual(['GET', 'yes', '']);
		expect(hits).toBe(2);
		expect(await (await branch.post('/busy', {})).text()).toBe('busy');
		expect((await branch.get('/wait')).status).toBe(503);
		expect((await branch.get('/redirect')).status).toBe(302);
		expect(hits).toBe(5);
		expect(await (await api.put('/', { a: 1 })).json()).toEqual(['PUT', null, '{"a":1}']);
		expect(await (await api.patch('/', 1)).json()).toEqual(['PATCH', null, '1']);
		expect(await (await api.delete('/')).json()).toEqual(['DELETE', null, '']);
	} finally {
		server.stop(true);
	}
});
