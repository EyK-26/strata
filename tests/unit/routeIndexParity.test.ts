import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BunRequest, Server } from 'bun';

import { convertAppRoutesToBunRoutes, createWebServer } from '#bootstrap/web/server';
import { Logger } from '#core/logging/logger';

import { compileRouteMap } from '../../src/bootstrap/routeCompiler';
import { indexRoutes, UNDECODABLE } from '../../src/bootstrap/web/routeIndex';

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

	return compileRouteMap({ ...fixtures, ...fillers });
}

function frameworkServer(
	routes: Parameters<typeof createWebServer>[0]['routes'],
	usesBunRoutes: boolean,
) {
	const listen = spyOn(Bun, 'serve');

	let server: Server<unknown> | undefined;

	try {
		server = createWebServer({
			port: 0,
			native: { hostname },
			logger: new Logger('route-index-test', { level: 'error' }),
			routes,
		});

		expect(listen).toHaveBeenCalledTimes(1);
		expect(listen.mock.calls[0]?.[0].routes !== undefined).toBe(usesBunRoutes);

		return server;
	} catch (error) {
		void server?.stop(true);

		throw error;
	} finally {
		listen.mockRestore();
	}
}

async function observe(server: Server<unknown>, path: string, method: string) {
	const response = await fetch(new URL(path, server.url), {
		method,
		headers: { accept: 'application/json' },
	});

	const body = await response.text();

	const selection = response.headers.get('x-selection');

	return {
		status: response.status,
		allow: response.headers.get('allow'),
		selection: selection ? JSON.parse(selection) : null,
		body: response.status === 200 || method === 'HEAD' ? body : '',
	};
}

test.each([255, 256, 1_000, 4_000])(
	'%i callable paths preserve Bun HTTP route selection',
	async (size) => {
		const routes = declarations(size);

		expect(Object.keys(routes)).toHaveLength(size);

		const framework = frameworkServer(routes, size < 256);

		try {
			// Only the handler adapters are shared. Bun registers and selects these paths itself.
			const native = Bun.serve({
				hostname,
				port: 0,
				routes: convertAppRoutesToBunRoutes(routes),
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
					[`/fill/r${size - 8}/real`, 'GET', 200, `filler ${size - 8}`, { id: 'real' }],
				] as const) {
					const expected = await observe(native, path, method);

					expect(expected.status).toBe(status);
					expect(expected.selection).toEqual(route ? { route, params } : null);
					expect(await observe(framework, path, method)).toEqual(expected);

					if (method === 'HEAD') {
						expect(expected.body).toBe('');
					}
				}
			} finally {
				await native.stop(true);
			}
		} finally {
			await framework.stop(true);
		}
	},
	30_000,
);

test('a native file keeps a large callable map on Bun and wins over overlapping handlers', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'strata-route-index-'));

	try {
		const file = join(directory, 'fixture.txt');

		await writeFile(file, 'fixture asset');

		const callable = declarations(256);

		const asset = { '/items/asset.txt': Bun.file(file) };

		const framework = frameworkServer({ ...callable, ...asset }, true);

		try {
			const native = Bun.serve({
				hostname,
				port: 0,
				routes: { ...convertAppRoutesToBunRoutes(callable), ...asset },
				fetch: () => new Response(null, { status: 404 }),
			});

			try {
				for (const [method, body] of [
					['GET', 'fixture asset'],
					['HEAD', ''],
					['POST', 'fixture asset'],
				] as const) {
					const expected = await observe(native, '/items/asset.txt', method);

					expect(expected).toEqual({ status: 200, allow: null, selection: null, body });
					expect(await observe(framework, '/items/asset.txt', method)).toEqual(expected);
				}

				expect(await observe(framework, '/items/other', 'GET')).toEqual(
					await observe(native, '/items/other', 'GET'),
				);
			} finally {
				await native.stop(true);
			}
		} finally {
			await framework.stop(true);
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a parameter that does not decode is told apart from a missing route', async () => {
	const dispatch = indexRoutes({ '/items/:id': 'item' });

	if (typeof dispatch !== 'function') {
		throw new Error('Expected an index.');
	}

	expect(dispatch(new Request('http://app.test/items/%E0'), '/items/%E0')).toBe(UNDECODABLE);

	const framework = frameworkServer(declarations(256), false);

	try {
		const response = await fetch(new URL('/items/%E0', framework.url), {
			headers: { accept: 'application/json' },
		});

		expect([response.status, await response.json()]).toEqual([
			400,
			{ code: 'bad_request', error: 'Bad Request' },
		]);
	} finally {
		await framework.stop(true);
	}
});
