import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BunRequest, Server } from 'bun';

import { compileMap } from '../helpers/compileRoutes';
import { bunRoutes, inProcess } from '../helpers/openServer';

const hostname = '127.0.0.1';

function handler(name: string) {
	return (request: BunRequest<string>) => {
		const body = JSON.stringify({ route: name, params: request.params });

		return new Response(body, {
			headers: { 'content-type': 'application/json', 'x-selection': body },
		});
	};
}

function declarations(size: number) {
	const fixtures = {
		'/items/:id': { GET: handler('item'), HEAD: handler('item head') },
		'/items/featured': handler('featured'),
		'/items/*': handler('item fallback'),
		'/branch/static/end': handler('literal branch'),
		'/branch/:team/last': handler('team branch'),
		'/branch/:user/settings': handler('user branch'),
		'/branch/:thing/files/*': handler('file fallback'),
	};

	const fillers = Object.fromEntries(
		Array.from({ length: size - Object.keys(fixtures).length }, (_, i) => [
			`/fill/r${i}/:id`,
			handler(`filler ${i}`),
		]),
	);

	return compileMap({ ...fixtures, ...fillers });
}

type Send = (request: Request) => Promise<Response>;

async function observe(send: Send, server: Server<unknown>, path: string, method: string) {
	const response = await send(
		new Request(new URL(path, server.url).href, {
			method,
			headers: { accept: 'application/json' },
		}),
	);

	const body = await response.text();

	const selection = response.headers.get('x-selection');

	return {
		status: response.status,
		allow: response.headers.get('allow'),
		selection: selection ? JSON.parse(selection) : null,
		body: response.status === 200 || method === 'HEAD' ? body : '',
	};
}

test.each([10, 1_000])('in-process dispatch of %i paths selects as Bun does', async (size) => {
	const routes = declarations(size);

	expect(Object.keys(routes)).toHaveLength(size);

	const direct = inProcess({ env: {}, routes });

	try {
		// Only the handler adapters are shared. Bun registers and selects these paths itself.
		const native = Bun.serve({
			hostname,
			port: 0,
			routes: bunRoutes(routes),
			fetch: () => new Response(null, { status: 404 }),
		});

		try {
			for (const [path, method, status, route, params] of [
				['/items/featured', 'GET', 200, 'featured', {}],
				['/items/featured', 'HEAD', 200, 'featured', {}],
				['/items/a%2Fb%20c?debug=1', 'GET', 200, 'item', { id: 'a/b c' }],
				['/items/%252F', 'GET', 200, 'item', { id: '%2F' }],
				['/items/two', 'HEAD', 200, 'item head', { id: 'two' }],
				['/items/two', 'POST', 405, null, null],
				['/items/featured', 'PATCH', 405, null, null],
				['/items/deep/path', 'POST', 200, 'item fallback', {}],
				['/items/', 'GET', 200, 'item fallback', {}],
				['/items', 'GET', 404, null, null],
				['/Items/featured', 'GET', 404, null, null],
				['/unlisted', 'HEAD', 404, null, null],
				['/branch/static/end', 'GET', 200, 'literal branch', {}],
				['/branch/static/last', 'GET', 200, 'team branch', { team: 'static' }],
				['/branch/ada/settings', 'GET', 200, 'user branch', { user: 'ada' }],
				['/branch/ada/files/a/b', 'GET', 200, 'file fallback', { thing: 'ada' }],
				['/fill/r0/real', 'GET', 200, 'filler 0', { id: 'real' }],
			] as const) {
				const expected = await observe(fetch, native, path, method);

				expect(expected.status).toBe(status);
				expect(expected.selection).toEqual(route ? { route, params } : null);
				expect(await observe(direct, native, path, method)).toEqual(expected);

				if (method === 'HEAD') {
					expect(expected.body).toBe('');
				}
			}
		} finally {
			await native.stop(true);
		}
	} finally {
		await direct.drain();
	}
});

test('a native file wins over overlapping handlers in process as on Bun', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'strata-route-index-'));

	try {
		const file = join(directory, 'fixture.txt');

		await writeFile(file, 'fixture asset');

		const callable = declarations(10);

		const asset = { '/items/asset.txt': Bun.file(file) };

		const direct = inProcess({ env: {}, routes: { ...callable, ...asset } });

		try {
			const native = Bun.serve({
				hostname,
				port: 0,
				routes: { ...bunRoutes(callable), ...asset },
				fetch: () => new Response(null, { status: 404 }),
			});

			try {
				for (const [method, body] of [
					['GET', 'fixture asset'],
					['HEAD', ''],
					['POST', 'fixture asset'],
				] as const) {
					const expected = await observe(fetch, native, '/items/asset.txt', method);

					expect(expected).toEqual({ status: 200, allow: null, selection: null, body });
					expect(await observe(direct, native, '/items/asset.txt', method)).toEqual(expected);
				}

				expect(await observe(direct, native, '/items/other', 'GET')).toEqual(
					await observe(fetch, native, '/items/other', 'GET'),
				);
			} finally {
				await native.stop(true);
			}
		} finally {
			await direct.drain();
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('in process a parameter that does not decode is a bad request and a file is served', async () => {
	const direct = inProcess({
		env: {},
		routes: { ...declarations(10), '/files/:name': Bun.file(import.meta.path) },
	});

	try {
		const response = await direct(
			new Request('http://app.test/items/%E0', { headers: { accept: 'application/json' } }),
		);

		expect([response.status, await response.json()]).toEqual([
			400,
			{ code: 'bad_request', error: 'Bad Request' },
		]);
		expect((await direct(new Request('http://app.test/files/%E0'))).status).toBe(200);
	} finally {
		await direct.drain();
	}
});
