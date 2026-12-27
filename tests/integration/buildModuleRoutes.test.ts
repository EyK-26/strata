import { describe, expect, test } from 'bun:test';

import { buildModuleRoutes } from '#bootstrap/buildModuleRoutes';
import { CORE_AUTH_TOKEN, CORE_POLICY_GATE_TOKEN, QUEUE_TOKEN } from '#bootstrap/config';
import type { AppModule } from '#bootstrap/contracts';
import { compileRoutePlan } from '#bootstrap/routeCompiler';
import { publishRoutePlan } from '#bootstrap/routeMetadata';
import { getRouteInventory } from '#bootstrap/routePlan';
import { defineRoutes, get, post } from '#bootstrap/routes';
import { createWebServer } from '#bootstrap/web/server';
import { registerAppOpenApiRoutes } from '#cli/openapi';
import { AuthManager, GuestGuard } from '#core/auth/guard';
import { PolicyGate } from '#core/auth/policy';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import { SimpleCacheStore } from '#core/cache/simpleCacheStore';
import { CORE_ABILITY_CHECKER_TOKEN } from '#core/contracts/serviceTokens';
import { csrfTokenOptionsFromEnvironment, resolveCsrfTokenForRequest } from '#core/http/csrfToken';
import { runWithRequestMeta } from '#core/http/requestMetaContext';

import { buildApplicationRoutes } from '../../src/bootstrap/application/compose';
import { ServiceContainer } from '../../src/core/contracts/container';
import { guestGuardOptions } from '../helpers/devAuthHeaders';
import { inlineQueue } from '../helpers/inlineQueue';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { routeHandler } from '../helpers/routeHandler';
import { createMockDependencies } from '../unit/testHelpers';

const fixtureModule: AppModule = {
	name: 'reports',
	routes: defineRoutes({ summary: get('/reports/summary', () => ({ ok: true })) }),
};

function createTestDependencies() {
	const container = new ServiceContainer();

	const dependencies = createMockDependencies(
		container,
		new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
	);

	dependencies.container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));
	dependencies.container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate());
	dependencies.container.set(QUEUE_TOKEN, inlineQueue());
	dependencies.container.set(CORE_ABILITY_CHECKER_TOKEN, {
		requireAbility: () => undefined,
		tokenCan: () => true,
	});

	return dependencies;
}

const loginModule: AppModule = {
	name: 'auth',
	routes: defineRoutes({
		csrf: get('/auth/csrf', ({ request }) => ({
			token: resolveCsrfTokenForRequest(request, csrfTokenOptionsFromEnvironment(process.env)),
		})),
		login: post('/auth/login', () => ({ ok: true })),
	}),
};

/** Where each operation is served and behind which surface. */
function served(routes: object) {
	return getRouteInventory(routes).map(({ method, path, middleware }) => ({
		method,
		path,
		middleware: middleware.filter((name) => name === 'global' || name === 'web' || name === 'api'),
	}));
}

describe('buildModuleRoutes', () => {
	test('composed application browser routes stay outside API-only OpenAPI', async () => {
		const routes = buildApplicationRoutes(
			createTestDependencies(),
			[
				{
					name: 'application',
					routes: defineRoutes({ items: get('/items', () => []) }),
					webRoutes: defineRoutes({ login: get('/login', () => new Response('login')) }),
				},
			],
			{ frontend: 'react' },
		);

		expect(served(routes).filter((route) => route.path === '/login')).toMatchObject([
			{ method: 'GET', path: '/login', middleware: ['global', 'web'] },
			{ method: 'HEAD', path: '/login', middleware: ['global', 'web'] },
		]);
		expect(
			(await registerAppOpenApiRoutes(async () => ({ routes }))).map((route) => route.path),
		).toEqual(['/api/v1/items', '/api/v1/items']);
	});
	test('maps guest CSRF failures on wrap(api) routes to JSON 403', async () => {
		const previousTenancy = process.env.TENANCY_DRIVER;

		process.env.TENANCY_DRIVER = 'none';
		try {
			const dependencies = createTestDependencies();

			const routes = buildModuleRoutes(dependencies, {
				modules: [loginModule],
			});

			const login = routeHandler(routes, '/api/v1/auth/login', 'POST');

			const csrfGet = routeHandler(routes, '/api/v1/auth/csrf');

			const blocked = await login(
				new Request('http://example.test/api/v1/auth/login', { method: 'POST' }),
			);

			expect(blocked.status).toBe(403);
			expect(await blocked.json()).toEqual({
				error: 'Invalid or missing CSRF token.',
				code: 'csrf_token_mismatch',
			});

			const issued = await runWithRequestMeta({ ipAddress: null, userAgent: null }, async () =>
				csrfGet(new Request('http://example.test/api/v1/auth/csrf')),
			);

			expect(issued.status).toBe(200);
			const body = (await issued.json()) as { token: string };

			const cookie = issued.headers.getSetCookie()[0]?.split(';')[0] ?? '';

			expect(decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1))).toBe(body.token);
			expect(issued.headers.getSetCookie().filter((item) => item.includes('csrf='))).toHaveLength(
				1,
			);

			const allowed = await login(
				new Request('http://example.test/api/v1/auth/login', {
					method: 'POST',
					headers: {
						cookie,
						'x-csrf-token': body.token,
						'content-type': 'application/json',
						origin: 'http://example.test',
					},
					body: JSON.stringify({ email: 'demo@example.com' }),
				}),
			);

			expect(allowed.status).toBe(200);
			expect(await allowed.json()).toEqual({ ok: true });
		} finally {
			restoreEnvVar('TENANCY_DRIVER', previousTenancy);
		}
	});

	test('builds prefixed module routes from supplied modules', () => {
		const dependencies = createTestDependencies();

		const routes = buildModuleRoutes(dependencies, {
			modules: [fixtureModule],
		});

		expect(Object.keys(routes['/api/v1/reports/summary'] ?? {})).toEqual(['GET']);
	});

	test('creates independent inventories for separate route maps', () => {
		const dependencies = createTestDependencies();

		const firstCount = buildModuleRoutes(dependencies, {
			modules: [fixtureModule],
		});

		const secondCount = buildModuleRoutes(dependencies, {
			modules: [
				{ name: 'more', routes: defineRoutes({ more: get('/more', () => new Response()) }) },
			],
		});

		expect(Object.keys(firstCount).length).toBeGreaterThan(0);
		expect(Object.keys(secondCount).length).toBeGreaterThan(0);
	});
	test('carries the contract of a route to its prefixed path', () => {
		const routes = buildModuleRoutes(createTestDependencies(), {
			modules: [
				{
					name: 'reports',
					routes: defineRoutes({
						summary: get('/reports/summary', () => null, { summary: 'Summary contract' }),
					}),
				},
			],
		});

		expect(
			getRouteInventory(routes).find(
				(route) => route.path === '/api/v1/reports/summary' && route.method === 'GET',
			)?.openApi?.summary,
		).toBe('Summary contract');
	});

	test('merges disjoint module methods and retains each operation contract', () => {
		const routes = buildModuleRoutes(createTestDependencies(), {
			modules: [
				{
					name: 'read',
					routes: defineRoutes({
						shared: get('/shared', () => new Response('read'), { summary: 'Read' }),
					}),
				},
				{
					name: 'write',
					routes: defineRoutes({
						shared: post('/shared', () => new Response('write'), { summary: 'Write' }),
					}),
				},
			],
		});

		expect(Object.keys(routes['/api/v1/shared'] ?? {})).toEqual(['GET', 'POST']);
		expect(
			getRouteInventory(routes)
				.filter((route) => route.method !== 'HEAD')
				.map((route) => route.openApi?.summary),
		).toEqual(['Read', 'Write']);
	});

	test('rejects a path two modules declare without changing existing inventories', () => {
		const routes = buildModuleRoutes(createTestDependencies(), { modules: [fixtureModule] });

		const before = getRouteInventory(routes);

		const declaring = (name: string): AppModule => ({
			name,
			routes: defineRoutes({ shared: get('/shared', () => new Response(name)) }),
		});

		expect(() =>
			buildModuleRoutes(createTestDependencies(), {
				modules: [declaring('first'), declaring('second')],
			}),
		).toThrow('Duplicate route');
		expect(getRouteInventory(routes)).toEqual(before);
	});

	test('serves API and web module routes composed into one map, with their inventory', async () => {
		const dependencies = createTestDependencies();

		const shared = buildModuleRoutes(dependencies, {
			modules: [
				{
					name: 'read',
					routes: defineRoutes({
						shared: get('/shared', () => new Response('read'), {
							auth: 'guest',
							summary: 'Read contract',
						}),
					}),
				},
				{
					name: 'write',
					routes: defineRoutes({
						shared: post('/shared', () => new Response('write'), {
							auth: 'guest',
							summary: 'Write contract',
						}),
					}),
				},
			],
		});

		const pages = buildModuleRoutes(dependencies, {
			surfaces: ['web'],
			modules: [
				{
					name: 'pages',
					webRoutes: defineRoutes({
						page: get(
							'/owned-page',
							() =>
								new Response('<!doctype html><p>Owned page</p>', {
									headers: { 'content-type': 'text/html; charset=utf-8' },
								}),
							{ auth: 'guest' },
						),
					}),
				},
			],
		});

		const plan = compileRoutePlan([
			{ name: 'web', routes: pages },
			{ name: 'application', routes: shared },
		]);

		const routes = publishRoutePlan(plan, plan.routes);

		const api = ['global', 'api', 'csrf', 'guest', 'throttle:api'];

		expect(
			getRouteInventory(routes)
				.filter((route) => route.path === '/api/v1/shared')
				.map(({ method, middleware, openApi }) => [method, middleware, openApi?.summary]),
		).toEqual([
			['GET', api, 'Read contract'],
			['POST', api, 'Write contract'],
			['HEAD', api, 'Read contract'],
		]);
		expect(
			getRouteInventory(routes).find(
				(route) => route.path === '/owned-page' && route.method === 'GET',
			)?.middleware,
		).toEqual(['global', 'web', 'csrf', 'guest']);

		const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes });

		try {
			const url = new URL('/api/v1/shared', server.url);

			const read = await fetch(url);

			expect(await read.text()).toBe('read');
			expect(read.headers.get('x-request-id')).toBeTruthy();
			const head = await fetch(url, { method: 'HEAD' });

			expect(head.status).toBe(200);
			expect(await head.text()).toBe('');
			const page = await fetch(new URL('/owned-page', server.url));

			expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
			expect(await page.text()).toBe('<!doctype html><p>Owned page</p>');
		} finally {
			await server.stop(true);
		}
	});

	test('mounts the web routes of the modules that declare them', () => {
		let built = 0;

		class Counted {
			constructor() {
				built++;
			}

			show() {
				return new Response('counted');
			}
		}

		const routes = buildModuleRoutes(createTestDependencies(), {
			surfaces: ['web'],
			modules: [
				{ name: 'api-only', routes: defineRoutes({ only: get('/only', [Counted, 'show']) }) },
				{
					name: 'first',
					webRoutes: defineRoutes({ read: get('/shared', () => new Response('first')) }),
				},
				{
					name: 'second',
					webRoutes: defineRoutes({ write: post('/shared', () => new Response('second')) }),
				},
			],
		});

		expect(built).toBe(0);
		expect(served(routes)).toEqual([
			{ method: 'GET', path: '/shared', middleware: ['global', 'web'] },
			{ method: 'POST', path: '/shared', middleware: ['global', 'web'] },
			{ method: 'HEAD', path: '/shared', middleware: ['global', 'web'] },
		]);
	});
});
