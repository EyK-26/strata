import { describe, expect, test } from 'bun:test';

import { buildModuleRoutes } from '@getstrata/bootstrap/buildModuleRoutes';
import {
	CORE_AUTH_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_QUEUE_TOKEN,
} from '@getstrata/bootstrap/config';
import type { AppModule } from '@getstrata/bootstrap/contracts';
import { getRouteInventory } from '@getstrata/bootstrap/routePlan';
import { defineRoutes, get, post } from '@getstrata/bootstrap/routes';
import { routeHandler } from '@getstrata/bootstrap/testing';
import { registerAppOpenApiRoutes } from '@getstrata/cli/openapi';
import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import { PolicyGate } from '@getstrata/core/auth/policy';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import { CORE_ABILITY_CHECKER_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import {
	csrfTokenOptionsFromEnvironment,
	resolveCsrfTokenForRequest,
} from '@getstrata/core/http/csrfToken';
import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';

import { buildApplicationRoutes } from '../../src/bootstrap/application/compose';
import { ServiceContainer } from '../../src/core/contracts/container';
import { defineTestApplication } from '../helpers/definedApplication';
import { guestGuardOptions } from '../helpers/devAuthHeaders';
import { inlineQueue } from '../helpers/inlineQueue';
import { restoreEnvVar } from '../helpers/restoreEnv';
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
	dependencies.container.set(CORE_QUEUE_TOKEN, inlineQueue());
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
			apiPrefix: '/api',
			modules: [fixtureModule],
		});

		expect(Object.keys(routes['/api/reports/summary'] ?? {})).toEqual(['GET']);
	});

	test.each([
		['trailing slash', '/backend/', undefined, '/backend/badges'],
		['surrounding whitespace', '  backend///  ', undefined, '/backend/badges'],
		['explicit mount', '  /backend/  ', '/mounted', '/mounted/badges'],
	] as const)('uses the configured API prefix with %s', async (_label, configured, mount, path) => {
		const module: AppModule = {
			name: 'badges',
			routes: defineRoutes({ badges: get('/badges', () => ({ badges: [] })) }),
		};

		const fixture = await defineTestApplication({}, 'module_route_prefix');

		const booted = await fixture.app.boot({
			environment: { ...fixture.environment, APP_ENV: 'test', API_PREFIX: configured },
		});

		const { context } = booted;

		try {
			const routes = buildModuleRoutes(context.dependencies, {
				apiPrefix: mount,
				modules: [module],
			});

			expect(served(routes)).toMatchObject([
				{ method: 'GET', path, middleware: ['global', 'api'] },
				{ method: 'HEAD', path, middleware: ['global', 'api'] },
			]);

			const server = Bun.serve({
				hostname: '127.0.0.1',
				port: 0,
				routes: routes as never,
				fetch: () => new Response(null, { status: 404 }),
			});

			try {
				const response = await fetch(new URL(path, server.url));

				expect(response.status).toBe(200);
				expect(await response.json()).toEqual({ badges: [] });
				expect((await fetch(new URL(path, server.url), { method: 'HEAD' })).status).toBe(200);
				expect((await fetch(new URL('/mounted/backend/badges', server.url))).status).toBe(404);
			} finally {
				await server.stop(true);
			}
		} finally {
			await booted.application.stop();
			await fixture.cleanup();
		}
	});

	test('creates independent inventories for separate route maps', () => {
		const dependencies = createTestDependencies();

		const firstCount = buildModuleRoutes(dependencies, {
			apiPrefix: '/api',
			modules: [fixtureModule],
		});

		const secondCount = buildModuleRoutes(dependencies, {
			apiPrefix: '/api',
			modules: [
				{ name: 'more', routes: defineRoutes({ more: get('/more', () => new Response()) }) },
			],
		});

		expect(Object.keys(firstCount).length).toBeGreaterThan(0);
		expect(Object.keys(secondCount).length).toBeGreaterThan(0);
	});
	test('carries the contract of a route to its prefixed path', () => {
		const routes = buildModuleRoutes(createTestDependencies(), {
			apiPrefix: '/api',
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
				(route) => route.path === '/api/reports/summary' && route.method === 'GET',
			)?.openApi?.summary,
		).toBe('Summary contract');
	});

	test('merges disjoint module methods and retains each operation contract', () => {
		const routes = buildModuleRoutes(createTestDependencies(), {
			apiPrefix: '/api/',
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

		expect(Object.keys(routes['/api/shared'] ?? {})).toEqual(['GET', 'POST']);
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
				apiPrefix: '/api/',
				modules: [declaring('first'), declaring('second')],
			}),
		).toThrow('Duplicate route');
		expect(getRouteInventory(routes)).toEqual(before);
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
