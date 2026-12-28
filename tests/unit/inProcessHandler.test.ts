import { expect, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';

import { defineRoutes, post } from '#bootstrap/routes';

import { ServiceContainer } from '../../src/core/contracts/container';
import bundle from '../fixtures/native/index.html';
import { moduleRoutes } from '../helpers/compileRoutes';
import { inProcess, serve } from '../helpers/openServer';

import { createMockDependencies } from './testHelpers';

const environment = { APP_ENV: 'test', APP_DEBUG: 'false' };

const fixtures = `${import.meta.dir}/../fixtures/native`;

test('in-process routing shares native method, parameter, priority and preflight behavior', async () => {
	const routes = {
		'/items/static': { GET: () => Response.json({ selected: 'static' }) },
		'/items/:id': {
			GET: (request: Request & { params: Record<string, string> }) =>
				Response.json({ selected: request.params.id }),
		},
		'/wild/*': () => new Response('wild'),
	};

	const handle = inProcess({ routes, env: environment });

	const server = serve({
		routes,
		env: environment,
		port: 0,
		hostname: '127.0.0.1',
	});

	try {
		for (const [path, method] of [
			['/items/static', 'GET'],
			['/items/a%20b', 'GET'],
			['/items/7', 'POST'],
			['/items/7', 'HEAD'],
			['/items/7', 'OPTIONS'],
			['/wild/nested/path', 'GET'],
			['/missing', 'HEAD'],
		] as const) {
			const direct = await handle(new Request(`http://test.local${path}`, { method }));

			const native = await fetch(new URL(path, server.url), { method });

			expect(direct.status).toBe(native.status);
			expect(direct.headers.get('allow')).toBe(native.headers.get('allow'));
			expect(await direct.text()).toBe(await native.text());
		}

		expect((await handle(new Request('http://test.local/missing'))).status).toBe(404);
		expect((await handle(new Request('http://test.local/items/%GG'))).status).toBe(400);
	} finally {
		await server.stop(true);
		await handle.drain();
	}
});

test('asset routes answer in process as they do on the server', async () => {
	const routes = {
		'/page': bundle,
		'/terms': Bun.file(`${fixtures}/index.html`),
		'/gone': Bun.file(`${fixtures}/no-such-file`),
		'/assets/*': { dir: fixtures },
		'/items': () => new Response('items'),
		'/items/:id': () => new Response('item'),
	};

	const handle = inProcess({ routes, env: environment });

	const server = serve({ routes, env: environment, port: 0, hostname: '127.0.0.1' });

	const compared = [
		'content-type',
		'content-length',
		'content-range',
		'accept-ranges',
		'cache-control',
		'etag',
		'last-modified',
		'location',
		'allow',
	];

	const both = async (path: string, init: RequestInit = {}) => {
		const answers = await Promise.all(
			[
				handle(new Request(`https://test.local${path}`, init)),
				fetch(new URL(path, server.url), { ...init, redirect: 'manual' }),
			].map(async (pending) => {
				const response = await pending;

				// Each development server stamps a bundle with ids of its own.
				const stamped = path === '/page' && response.status === 200;

				// Only a socket states the length of a refusal.
				const refused = response.status >= 400;

				return {
					status: response.status,
					headers: compared
						.filter((name) => !stamped || name !== 'etag')
						.filter((name) => !refused || name !== 'content-length')
						.map((name) => response.headers.get(name)),
					body: (await response.text()).replace(/index-[0-9a-f]+/g, 'index'),
				};
			}),
		);

		expect(answers[0]).toEqual(answers[1] as (typeof answers)[number]);

		return answers[0] as (typeof answers)[number];
	};

	try {
		const file = await both('/terms');

		expect(file.body).toBe(await Bun.file(`${fixtures}/index.html`).text());

		for (const path of ['/terms', '/assets/index.html', '/assets/', '/page']) {
			expect((await both(path)).status).toBe(200);

			const head = await both(path, { method: 'HEAD' });

			expect(head.body).toBe('');
		}

		for (const path of ['/terms', '/assets/index.html']) {
			const range = await both(path, { headers: { range: 'bytes=0-3' } });

			expect(range.status).toBe(206);

			const answer = await handle(new Request(`http://test.local${path}`));

			const cached = await both(path, {
				headers: { 'if-modified-since': answer.headers.get('last-modified') ?? '' },
			});

			expect(cached.status).toBe(304);
		}

		expect((await both('/assets/missing')).status).toBe(404);
		expect((await both('/gone')).status).toBe(404);
		expect((await both('/page', { method: 'POST' })).status).toBe(405);
		expect((await both('/page', { method: 'OPTIONS' })).status).toBe(204);
		expect((await both('/terms', { method: 'POST', body: 'sent' })).status).toBe(200);
		expect((await both('/gone', { method: 'POST', body: 'sent' })).status).toBe(404);
		expect((await both('/nowhere')).status).toBe(404);
		expect((await handle(new Request('http://test.local/items/%GG'))).status).toBe(400);

		// What the bundle's page loads is served too.
		const [script] = /\/[^"']+\.js/.exec((await both('/page')).body) ?? [];

		const [served] = /\/[^"']+\.js/.exec(
			await (await handle(new Request('http://test.local/page'))).text(),
		) ?? [''];

		expect(script).toBeDefined();
		expect((await handle(new Request(`http://test.local${served}`))).status).toBe(200);
		expect(await (await handle(new Request('http://test.local/items'))).text()).toBe('items');
	} finally {
		await server.stop(true);
		await handle.drain();
	}

	// A drained handler answers again.
	expect((await handle(new Request('http://test.local/terms'))).status).toBe(200);
	await handle.drain();
});

test('what Bun does not serve is answered in process, for the request as it came', async () => {
	const seen: [string, string | undefined][] = [];

	const visitor = new AsyncLocalStorage<string>();

	const handle = inProcess({
		env: environment,
		routes: { '/gone': Bun.file(`${fixtures}/no-such-file`), '/page': bundle },
		missingPage: (request) => {
			seen.push([request.url, visitor.getStore()]);

			return Promise.resolve(new Response('missing', { status: 404 }));
		},
	});

	for (const name of ['first', 'second']) {
		const response = await visitor.run(name, () =>
			handle(
				new Request('http://acme.app.test/gone', {
					headers: { accept: 'text/html', cookie: 'a=b' },
				}),
			),
		);

		expect(await response.text()).toBe('missing');
	}

	expect(seen).toEqual([
		['http://acme.app.test/gone', 'first'],
		['http://acme.app.test/gone', 'second'],
	]);
	await handle.drain();
});

test('a route pattern an in-process request cannot match is refused', async () => {
	expect(() =>
		inProcess({
			env: environment,
			routes: { '/optional/:id?': () => new Response('invalid') },
		}),
	).toThrow('Invalid route path: /optional/:id? (routes)');
	expect(() =>
		inProcess({
			env: environment,
			routes: { '/optional/(id)': () => new Response('invalid') },
		}),
	).toThrow('Unsupported in-process route pattern');
});

test("a route's own body limit holds in process as on the server, above the default", async () => {
	const limit = 2 * 1024 * 1024;

	const app = moduleRoutes(createMockDependencies(new ServiceContainer()), {
		modules: [
			{
				name: 'application',
				routes: defineRoutes({
					large: post('/large', async ({ request }) => ({ size: (await request.text()).length }), {
						request: { maxBodyBytes: limit },
						csrf: 'exempt',
					}),
				}),
			},
		],
	});

	const handle = inProcess({ routes: app, env: environment });

	const upload = (size: number) =>
		handle(
			new Request('http://test.local/api/v1/large', { method: 'POST', body: 'a'.repeat(size) }),
		);

	for (const [size, status] of [
		[limit - 1, 200],
		[limit, 200],
		[limit + 1, 413],
	] as const) {
		expect((await upload(size)).status).toBe(status);
	}

	await handle.drain();
});
