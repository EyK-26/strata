import { describe, expect, test } from 'bun:test';

import { buildApplicationRoutes } from '@getstrata/bootstrap/application';
import { buildModuleRoutes } from '@getstrata/bootstrap/buildModuleRoutes';
import {
	CORE_AUTH_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_QUEUE_TOKEN,
} from '@getstrata/bootstrap/config';
import { createAppContext } from '@getstrata/bootstrap/context';
import type { AppModule } from '@getstrata/bootstrap/contracts';
import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createCoreProviders } from '@getstrata/bootstrap/providers';
import { composeRouteMaps, getRouteInventory } from '@getstrata/bootstrap/routePlan';
import { registerAppOpenApiRoutes } from '@getstrata/cli/openapi';
import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import { PolicyGate } from '@getstrata/core/auth/policy';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import { CORE_ABILITY_CHECKER_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import {
	csrfTokenOptionsFromEnvironment,
	resolveCsrfTokenForRequest,
} from '@getstrata/core/http/csrfToken';
import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { SyncQueue } from '@getstrata/core/queue';

import { guestGuardOptions } from '../helpers/devAuthHeaders';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';
import { restoreEnvVar } from '../helpers/restoreEnv';

import { createMockDependencies } from './testHelpers';

const fixtureModule: AppModule = {
	name: 'reports',
	routes() {
		return {
			'/reports/summary': async () => Response.json({ ok: true }),
		};
	},
};

function createTestDependencies() {
	const container = new ServiceContainer();

	const dependencies = createMockDependencies(
		container,
		new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
	);

	dependencies.container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));
	dependencies.container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate());
	dependencies.container.set(CORE_QUEUE_TOKEN, new SyncQueue());
	dependencies.container.set(CORE_ABILITY_CHECKER_TOKEN, {
		requireAbility: () => undefined,
		tokenCan: () => true,
	});

	return dependencies;
}

const loginModule: AppModule = {
	name: 'auth',
	routes({ kernel }) {
		return {
			'/api/v1/auth/csrf': {
				GET: kernel.wrap('api', async (request) =>
					Response.json({
						token: resolveCsrfTokenForRequest(
							request,
							csrfTokenOptionsFromEnvironment(process.env),
						),
					}),
				),
			},
			'/api/v1/auth/login': {
				POST: kernel.wrap('api', async () => Response.json({ ok: true })),
			},
		};
	},
};

describe('buildModuleRoutes', () => {
	test('composed application browser routes stay outside API-only OpenAPI', async () => {
		const routes = buildApplicationRoutes(
			createTestDependencies(),
			[
				{
					name: 'application',
					routes: () => composeRouteMaps({ '/api/items': { GET: () => Response.json([]) } }),
					webRoutes: () => composeRouteMaps({ '/login': { GET: () => new Response('login') } }),
				},
			],
			{ frontend: 'hybrid' },
		);

		expect(getRouteInventory(routes).filter((route) => route.path === '/login')).toEqual([
			{ method: 'GET', path: '/login', middleware: ['global', 'web'] },
			{ method: 'HEAD', path: '/login', middleware: ['global', 'web'] },
		]);
		expect(
			(await registerAppOpenApiRoutes(async () => ({ routes }))).map((route) => route.path),
		).toEqual(['/api/items', '/api/items']);
	});
	test('maps guest CSRF failures on wrap(api) routes to JSON 403', async () => {
		const previousTenancy = process.env.TENANCY_DRIVER;

		process.env.TENANCY_DRIVER = 'none';
		try {
			const dependencies = createTestDependencies();

			const routes = buildModuleRoutes(dependencies, {
				modules: [loginModule],
			});

			const login = (
				routes['/api/v1/auth/login'] as { POST: (request: Request) => Promise<Response> }
			).POST;

			const csrfGet = (
				routes['/api/v1/auth/csrf'] as { GET: (request: Request) => Promise<Response> }
			).GET;

			const blocked = await login(
				new Request('http://example.test/api/v1/auth/login', { method: 'POST' }),
			);

			expect(blocked.status).toBe(403);
			expect(await blocked.json()).toEqual({ error: 'Invalid or missing CSRF token.' });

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

		expect(typeof routes['/api/reports/summary']).toBe('function');
	});

	test.each([
		['trailing slash', '/backend/', undefined, '/backend/badges'],
		['surrounding whitespace', '  backend///  ', undefined, '/backend/badges'],
		['explicit mount', '  /backend/  ', '/mounted', '/mounted/badges'],
	] as const)('uses the core-provider prefix with %s', async (_label, configured, mount, path) => {
		const module: AppModule = {
			name: 'badges',
			routes({ apiPrefix = '/api/v1' }) {
				return { [`${apiPrefix}/badges`]: { GET: () => Response.json({ badges: [] }) } };
			},
		};

		const context = await createAppContext(
			createCoreProviders({
				APP_ENV: 'test',
				API_PREFIX: configured,
				DATABASE_URL: UNOPENED_POSTGRES.url,
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				OTEL_SDK_DISABLED: 'true',
			}),
			{
				connection: 'main',
				definition: {
					providers: [],
					services: createDatabaseBindings({
						default: 'main',
						connections: { main: UNOPENED_POSTGRES },
					}),
				},
				http: {
					tenancy: 'none',
					production: false,
					allowTenantDevHeaders: false,
					csrf: { token: csrfTokenOptionsFromEnvironment({ APP_ENV: 'test' }) },
					metadata: () => ({
						authenticate: async () => ({ status: 'absent', user: null, credentialSource: null }),
						memberships: async () => [],
						userTenantId: async () => 1,
						tenant: async () => null,
					}),
				},
			},
		);

		try {
			const routes = buildModuleRoutes(context.dependencies, {
				apiPrefix: mount,
				modules: [module],
			});

			expect(getRouteInventory(routes)).toEqual([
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
			await context.dispose();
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
			modules: [{ name: 'more', routes: () => ({ '/more': () => new Response() }) }],
		});

		expect(Object.keys(firstCount).length).toBeGreaterThan(0);
		expect(Object.keys(secondCount).length).toBeGreaterThan(0);
	});
	test('carries prefixed metadata and rejects orphaned API contracts', () => {
		const module: AppModule = {
			...fixtureModule,
			openApi: { '/reports/summary': { GET: { summary: 'Summary contract' } } },
		};

		const routes = buildModuleRoutes(createTestDependencies(), {
			apiPrefix: '/api',
			modules: [module],
		});

		expect(
			getRouteInventory(routes).find(
				(route) => route.path === '/api/reports/summary' && route.method === 'GET',
			)?.openApi?.summary,
		).toBe('Summary contract');
		expect(() =>
			buildModuleRoutes(createTestDependencies(), {
				modules: [{ ...fixtureModule, openApi: { '/html-only': { GET: { summary: 'Invalid' } } } }],
			}),
		).toThrow('no API route');
		expect(() =>
			buildModuleRoutes(createTestDependencies(), {
				modules: [
					{
						...fixtureModule,
						routes: () => ({ '/reports/summary': { GET: () => new Response() } }),
						openApi: { '/reports/summary': { POST: { summary: 'Invalid' } } },
					},
				],
			}),
		).toThrow('no API handler');
	});

	test('rejects metadata on a module with no API route hook', () => {
		const existing = buildModuleRoutes(createTestDependencies(), { modules: [fixtureModule] });

		const before = getRouteInventory(existing);

		expect(() =>
			buildModuleRoutes(createTestDependencies(), {
				modules: [
					{ name: 'missing-hook', openApi: { '/missing': { GET: { summary: 'Orphan' } } } },
				],
			}),
		).toThrow('no API route');
		expect(getRouteInventory(existing)).toBe(before);
		const empty = buildModuleRoutes(createTestDependencies(), {
			modules: [{ name: 'empty', openApi: {} }],
		});

		expect(getRouteInventory(empty)).toEqual([]);
	});

	test('merges disjoint module methods and retains each operation contract', () => {
		const routes = buildModuleRoutes(createTestDependencies(), {
			apiPrefix: '/api/',
			modules: [
				{
					name: 'read',
					routes: () => ({ '/shared': { GET: () => new Response('read') } }),
					openApi: { '/shared': { GET: { summary: 'Read' } } },
				},
				{
					name: 'write',
					routes: () => ({ shared: { POST: () => new Response('write') } }),
					openApi: { shared: { POST: { summary: 'Write' } } },
				},
			],
		});

		expect(Object.keys(routes['/api/shared'])).toEqual(['GET', 'POST']);
		expect(
			getRouteInventory(routes)
				.filter((route) => route.method !== 'HEAD')
				.map((route) => route.openApi?.summary),
		).toEqual(['Read', 'Write']);
	});

	test('rejects duplicate paths and normalized aliases without changing existing inventories', () => {
		const routes = buildModuleRoutes(createTestDependencies(), { modules: [fixtureModule] });

		const before = getRouteInventory(routes);

		for (const path of ['/shared', 'shared']) {
			expect(() =>
				buildModuleRoutes(createTestDependencies(), {
					apiPrefix: '/api/',
					modules: [
						{
							name: 'first',
							routes: () => ({ '/shared': () => new Response('first') }),
							openApi: { '/shared': { GET: { summary: 'Original' } } },
						},
						{ name: 'second', routes: () => ({ [path]: () => new Response('second') }) },
					],
				}),
			).toThrow('Duplicate route');
			expect(getRouteInventory(routes)).toEqual(before);
		}
	});
});
