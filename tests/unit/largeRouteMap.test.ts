import { expect, test } from 'bun:test';

import { inProcess, serve } from '../helpers/openServer';

test('large route tables and socket-free dispatch agree on precedence, parameters and methods', async () => {
	const literal = () => new Response('literal');

	const echo = (request: Request) => Response.json(Reflect.get(request, 'params'));

	const routes = {
		...Object.fromEntries(
			Array.from({ length: 1000 }, (_, i) => ['/catalog/r' + i + '/:id', { GET: echo }]),
		),
		'/catalog/r7/static': literal,
		'/catalog/:store/detail': echo,
		'/catalog/:region/:item/stock': echo,
		'/catalog/*': () => new Response('fallback'),
		'/files/:id': echo,
		'/files/known/details': literal,
		'/files/:user/other': echo,
	};

	const server = serve({ port: 0, hostname: '127.0.0.1', routes });

	const direct = inProcess({ env: {}, routes });

	try {
		for (const send of [(req: Request) => fetch(req), direct]) {
			const get = (path: string, method = 'GET') =>
				send(new Request(new URL(path, server.url).href, { method }));

			expect(await (await get('/catalog/r7/static')).text()).toBe('literal');
			expect(await (await get('/catalog/r999/a%2Fb?lang=en')).json()).toEqual({ id: 'a/b' });
			expect(await (await get('/catalog/r7/detail')).json()).toEqual({ id: 'detail' });
			expect(await (await get('/catalog/other/detail')).json()).toEqual({ store: 'other' });
			expect(await (await get('/catalog/r2/tool/stock')).json()).toEqual({
				region: 'r2',
				item: 'tool',
			});
			expect(await (await get('/files/known/other')).json()).toEqual({ user: 'known' });
			expect((await get('/catalog/r6/1', 'PATCH')).status).toBe(405);
			expect((await get('/catalog/r6/1', 'HEAD')).body).toBeNull();
			expect(await (await get('/catalog/r1/')).text()).toBe('fallback');
			expect((await get('/files/%XX')).status).toBe(400);
			expect((await get('/nothing')).status).toBe(404);
		}
	} finally {
		await direct.drain();
		await server.stop(true);
	}
});
