import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { buildModuleRoutes } from '@getstrata/bootstrap/buildModuleRoutes';
import { CORE_AUTH_TOKEN } from '@getstrata/bootstrap/config';
import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHttpKernel } from '@getstrata/bootstrap/httpKernel';
import { getRouteInventory } from '@getstrata/bootstrap/routePlan';
import { convertAppRoutesToBunRoutes, createWebServer } from '@getstrata/bootstrap/web/server';
import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import {
	createCsrfTokenCookie,
	csrfTokenOptionsFromEnvironment,
} from '@getstrata/core/http/csrfToken';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { generateOpenApiSpec } from '@getstrata/core/openapi/generator';

import { resolveHttpResponsePolicy } from '../../src/bootstrap/httpResponsePolicy';
import { guestGuardOptions } from '../helpers/devAuthHeaders';

import { createMockDependencies } from './testHelpers';

const keys = ['CORS_ALLOWED_ORIGINS', 'CORS_ADDITIONAL_ALLOWED_HEADERS', 'TENANCY_DRIVER'];

const previous = keys.map((key) => process.env[key]);

beforeEach(() => {
	process.env.CORS_ALLOWED_ORIGINS = 'https://client.example';
	process.env.CORS_ADDITIONAL_ALLOWED_HEADERS = 'Idempotency-Key';
	process.env.TENANCY_DRIVER = 'none';
});
afterEach(() => {
	keys.forEach((key, index) => {
		const value = previous[index];

		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	});
});
function preflight(origin = 'https://client.example') {
	return {
		method: 'OPTIONS',
		headers: {
			origin,
			'access-control-request-method': 'POST',
			'access-control-request-headers': 'authorization,idempotency-key,x-unapproved',
		},
	};
}

describe('native registered-route preflights', () => {
	test('generated authenticated method maps admit approved preflights without executing business handlers', async () => {
		const dependencies = createMockDependencies(new ServiceContainer());

		dependencies.container.set(
			CORE_AUTH_TOKEN,
			new AuthManager(new GuestGuard(guestGuardOptions())),
		);
		let writes = 0;

		const routes = buildModuleRoutes(dependencies, {
			modules: [
				{
					name: 'payments',
					routes({ kernel }) {
						return {
							'/api/v1/orders': {
								POST: kernel.route(
									async () => {
										writes++;

										return Response.json({ paid: false });
									},
									{ auth: 'required' },
								),
							},
						};
					},
				},
			],
		});

		const server = createWebServer({
			responsePolicy: resolveHttpResponsePolicy(process.env),
			port: 0,
			native: { hostname: '127.0.0.1' },
			routes,
		});

		try {
			const url = `http://127.0.0.1:${server.port}/api/v1/orders`;

			const allowed = await fetch(url, preflight());

			expect(allowed.status).toBe(204);
			expect(allowed.headers.get('access-control-allow-origin')).toBe('https://client.example');
			expect(allowed.headers.get('access-control-allow-credentials')).toBe('true');
			const headers =
				allowed.headers.get('access-control-allow-headers')?.toLowerCase().split(/,\s*/) ?? [];

			expect(headers).toContain('idempotency-key');
			expect(headers).toContain('authorization');
			expect(headers).not.toContain('x-unapproved');
			expect(writes).toBe(0);
			const rejected = await fetch(url, preflight('https://evil.example'));

			expect(rejected.status).toBe(204);
			expect(rejected.headers.get('access-control-allow-origin')).toBeNull();
			expect(rejected.headers.get('access-control-allow-headers')).toBeNull();
			const actual = await fetch(url, {
				method: 'POST',
				headers: { origin: 'https://client.example', 'Idempotency-Key': 'fixture-key' },
			});

			expect(actual.status).toBe(403);
			expect(await actual.json()).toHaveProperty('error');
			expect(writes).toBe(0);
			const spec = generateOpenApiSpec(getRouteInventory(routes));

			expect(Object.keys(spec.paths['/api/v1/orders'] ?? {})).toEqual(['post']);
			expect(getRouteInventory(routes).some((route) => route.method === 'OPTIONS')).toBe(false);
			expect(routes['/api/v1/orders']).not.toHaveProperty('OPTIONS');
			expect((await fetch(`http://127.0.0.1:${server.port}/unknown`, preflight())).status).toBe(
				404,
			);
		} finally {
			server.stop(true);
		}
	});

	test('callable routes serve GET and HEAD, refuse every other method and retain parameters', async () => {
		let calls = 0;

		const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

		const server = createWebServer({
			responsePolicy: resolveHttpResponsePolicy(process.env),
			port: 0,
			native: { hostname: '127.0.0.1' },
			enter: (request, work) => kernel.run(request, work),
			respond: (request, work) => kernel.runPublic(request, work),
			routes: {
				'/read': (request: Request) => {
					calls++;

					return new Response(request.method, {
						headers: { 'x-example': 'read', 'x-dispatched': request.method },
					});
				},
				'/things/:id': {
					PATCH: () => {
						calls++;

						return new Response(currentRequestMeta().routeTemplate);
					},
				},
				'/fallback/*': (request: Request) =>
					new Response('fallback', {
						status: 404,
						headers: { 'x-dispatched': request.method },
					}),
			},
		});

		try {
			const url = `http://127.0.0.1:${server.port}`;

			for (const path of ['/read', '/things/123', '/fallback/anything']) {
				expect((await fetch(`${url}${path}`, preflight())).status).toBe(204);
			}

			expect(calls).toBe(0);
			const get = await fetch(`${url}/read`);

			expect(await get.text()).toBe('GET');
			const head = await fetch(`${url}/read`, { method: 'HEAD' });

			expect(head.status).toBe(get.status);
			expect(head.headers.get('x-example')).toBe(get.headers.get('x-example'));
			expect(await head.text()).toBe('');

			const issued = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

			const headers = {
				cookie: issued.cookie.split(';')[0] ?? '',
				'x-csrf-token': issued.token,
				origin: url,
			};

			// TRACE, writes and extension methods never reach a bare handler.
			for (const method of ['POST', 'PATCH', 'TRACE', 'PROPFIND']) {
				const response = await fetch(`${url}/read`, {
					method,
					headers: method === 'TRACE' ? {} : headers,
				});

				expect(`${method} ${response.status}`).toBe(`${method} 405`);
				expect(response.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
				expect(response.headers.get('x-dispatched')).toBeNull();
				await response.body?.cancel();
			}

			// OPTIONS belongs to CORS, as on a method map, and never runs the handler.
			const options = await fetch(`${url}/read`, { method: 'OPTIONS', headers });

			expect(options.status).toBe(204);
			expect(options.headers.get('x-dispatched')).toBeNull();
			expect(calls).toBe(2);
			// A wildcard fallback answers every method, so unknown paths stay 404 for writes.
			for (const method of ['GET', 'POST', 'TRACE']) {
				const response = await fetch(`${url}/fallback/anything`, {
					method,
					headers: method === 'TRACE' ? {} : headers,
				});

				expect(`${method} ${response.status}`).toBe(`${method} 404`);
				expect(response.headers.get('x-dispatched')).toBe(method);
				await response.body?.cancel();
			}

			expect(await (await fetch(`${url}/things/123`, { method: 'PATCH', headers })).text()).toBe(
				'/things/:id',
			);
		} finally {
			server.stop(true);
		}
	});

	test('known method-map paths return 405 with Allow before reaching a fallback', async () => {
		let hits = 0;

		const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

		const server = createWebServer({
			port: 0,
			native: { hostname: '127.0.0.1' },
			respond: (request, work) => kernel.runPublic(request, work),
			routes: {
				'/items/:id': {
					GET: (request: Request & { params: { id: string } }) => {
						hits++;

						return new Response(request.params.id);
					},
					PATCH: () => new Response(null, { status: 204 }),
				},
				'/explicit-head': {
					GET: () => new Response('get'),
					HEAD: () => new Response('head', { status: 202 }),
				},
				'/static': new Response('static'),
				'/*': () => new Response('fallback', { status: 404 }),
			},
		});

		try {
			const url = `http://127.0.0.1:${server.port}`;

			for (const method of ['POST', 'TRACE']) {
				const response = await fetch(`${url}/items/123`, { method });

				expect(response.status).toBe(405);
				expect(response.headers.get('allow')).toBe('GET, PATCH, HEAD, OPTIONS');
				expect(response.headers.get('x-request-id')).toBeTruthy();
				expect(await response.json()).toEqual({ error: 'Method Not Allowed' });
			}

			expect(hits).toBe(0);
			expect(await (await fetch(`${url}/items/123`)).text()).toBe('123');
			const head = await fetch(`${url}/items/123`, { method: 'HEAD' });

			expect(head.status).toBe(200);
			expect(await head.text()).toBe('');
			expect(hits).toBe(2);

			const explicitHead = await fetch(`${url}/explicit-head`, { method: 'HEAD' });

			expect(explicitHead.status).toBe(202);
			expect(await explicitHead.text()).toBe('');

			expect(await (await fetch(`${url}/static`, { method: 'POST' })).text()).toBe('static');
			const staticMiss = await fetch(`${url}/static`, { method: 'TRACE' });

			expect(staticMiss.status).toBe(405);
			expect(staticMiss.headers.get('allow')).toBe('GET, HEAD, POST, PUT, DELETE, PATCH, OPTIONS');
			expect((await fetch(`${url}/missing`, { method: 'POST' })).status).toBe(404);
		} finally {
			server.stop(true);
		}
	});

	test('explicit OPTIONS handlers take precedence and invalid route entries do not acquire handlers', async () => {
		const invalid = convertAppRoutesToBunRoutes({ '/empty': {}, '/metadata': { nope: false } });

		expect(Object.keys(invalid)).toEqual([]);
		const server = createWebServer({
			responsePolicy: resolveHttpResponsePolicy(process.env),
			port: 0,
			native: { hostname: '127.0.0.1' },
			routes: {
				'/explicit': {
					GET: () => new Response('get'),
					OPTIONS: () => new Response(currentRequestMeta().routeTemplate, { status: 202 }),
				},
			},
		});

		try {
			const response = await fetch(`http://127.0.0.1:${server.port}/explicit`, preflight());

			expect(response.status).toBe(202);
			expect(await response.text()).toBe('/explicit');
		} finally {
			server.stop(true);
		}
	});

	test('directly converted routes dispatch without a tracker; synthesized preflights never run business handlers', async () => {
		let business = 0;

		const routes = convertAppRoutesToBunRoutes({
			'/read': () => {
				business++;

				return new Response(currentRequestMeta().routeTemplate);
			},
		});

		const handler = routes['/read'];

		if (!handler) {
			throw new Error('Expected route handler.');
		}

		type NativeRequest = Parameters<typeof handler>[0];

		// No native server: the converted handler is invoked directly, as an embedding host would.
		const server = undefined as unknown as Parameters<typeof handler>[1];

		const read = await handler(new Request('http://local.test/read') as NativeRequest, server);

		expect(await read.text()).toBe('/read');
		expect(business).toBe(1);

		const preflightResponse = await handler(
			new Request('http://local.test/read', preflight()) as NativeRequest,
			server,
		);

		expect(preflightResponse.status).toBe(204);
		expect(business).toBe(1);
	});

	test('CORS headers of a supplied policy extend preflights and invalid ones fail before serving', async () => {
		const policy = resolveHttpResponsePolicy(process.env);

		expect(() =>
			createWebServer({
				port: 0,
				native: { hostname: '127.0.0.1' },
				routes: { '/read': () => new Response('read') },
				responsePolicy: { ...policy, cors: { ...policy.cors, additionalAllowedHeaders: ['*'] } },
			}),
		).toThrow(TypeError);
		const server = createWebServer({
			port: 0,
			native: { hostname: '127.0.0.1' },
			routes: { '/read': () => new Response('read') },
			responsePolicy: {
				...policy,
				cors: {
					...policy.cors,
					additionalAllowedHeaders: [...(policy.cors?.additionalAllowedHeaders ?? []), 'X-Native'],
				},
			},
		});

		try {
			const response = await fetch(`http://127.0.0.1:${server.port}/read`, preflight());

			expect(response.headers.get('access-control-allow-headers')).toContain('X-Native');
			expect(response.headers.get('access-control-allow-headers')).toContain('Idempotency-Key');
		} finally {
			server.stop(true);
		}
	});
});

test('wildcard callbacks handle ordinary OPTIONS while transport handles CORS preflights', async () => {
	const business: string[] = [];

	const server = createWebServer({
		port: 0,
		env: { CORS_ALLOWED_ORIGINS: 'https://client.example' },
		native: { hostname: '127.0.0.1' },
		routes: {
			'/collection/*': (request: Request) => {
				business.push(request.method);

				return new Response('fallback', { status: 202 });
			},
		},
	});

	try {
		const url = new URL('/collection/unknown', server.url);

		const cors = await fetch(url, preflight());

		expect(cors.status).toBe(204);
		expect(cors.headers.get('access-control-allow-origin')).toBe('https://client.example');
		expect(business).toEqual([]);
		const ordinary = await fetch(url, {
			method: 'OPTIONS',
			headers: { origin: 'https://client.example' },
		});

		expect(ordinary.status).toBe(202);
		expect(await ordinary.text()).toBe('fallback');
		expect(business).toEqual(['OPTIONS']);
	} finally {
		await server.stop(true);
	}
});
