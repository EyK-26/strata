import { describe, expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import * as application from '@getstrata/bootstrap/application';
import {
	CORE_AUTH_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_QUEUE_TOKEN,
} from '@getstrata/bootstrap/config';
import * as context from '@getstrata/bootstrap/context';
import type { AppDependencies, ServiceProvider } from '@getstrata/bootstrap/contracts';
import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createAppContext, createAppDependencies } from '@getstrata/bootstrap/dependencies';
import * as discoverListenersModule from '@getstrata/bootstrap/discoverListeners';
import * as discoverModules from '@getstrata/bootstrap/discoverModules';
import { resolveMembershipService } from '@getstrata/bootstrap/membershipService';
import { createDefaultMiddleware } from '@getstrata/bootstrap/middleware';
import * as modules from '@getstrata/bootstrap/modules';
import { prefixRouteMap } from '@getstrata/bootstrap/prefixRouteMap';
import * as listeners from '@getstrata/bootstrap/providers/listeners';
import * as publicApi from '@getstrata/bootstrap/public-api';
import { buildRoutes } from '@getstrata/bootstrap/routes';
import { routeHandler } from '@getstrata/bootstrap/testing';
import * as web from '@getstrata/bootstrap/web/index';
import { absentAuth, invalidAuth } from '@getstrata/core/auth/authOutcome';
import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import { resolveMembershipService as coreResolveMembershipService } from '@getstrata/core/auth/membershipService';
import { PolicyGate } from '@getstrata/core/auth/policy';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import type { Application } from '@getstrata/core/contracts/application';
import { CORE_ABILITY_CHECKER_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { InvalidCredentialsError } from '@getstrata/core/errors/http';
import { requestIdMiddleware } from '@getstrata/core/http/middleware';
import { Schedule } from '@getstrata/core/scheduler/schedule';

import { guestGuardOptions } from '../helpers/devAuthHeaders';
import { inlineQueue } from '../helpers/inlineQueue';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { createMockDependencies } from '../unit/testHelpers';

describe('bootstrap re-export modules', () => {
	test('thin re-export modules expose the source implementations', () => {
		expect(modules.createModuleDiscovery).toBe(discoverModules.createModuleDiscovery);
		expect(modules.ensureModulesLoaded).toBe(discoverModules.ensureModulesLoaded);
		expect(listeners.discoverListeners).toBe(discoverListenersModule.discoverListeners);
		expect(resolveMembershipService).toBe(coreResolveMembershipService);
		expect(createAppContext).toBe(context.createAppContext);
	});

	test('the public API re-exports the same bindings as the modules that own them', () => {
		expect(publicApi.defineApp).toBe(application.defineApp);
		expect(publicApi.serveApplication).toBe(application.serveApplication);
		expect(publicApi.buildApplicationRoutes).toBe(application.buildApplicationRoutes);
		expect(publicApi.createAppContext).toBe(context.createAppContext);
		expect(publicApi.collectProviders).toBe(context.collectProviders);
		expect(publicApi.createAppDependencies).toBe(createAppDependencies);
		expect(publicApi.createModuleDiscovery).toBe(discoverModules.createModuleDiscovery);
		expect(publicApi.resolveMembershipService).toBe(coreResolveMembershipService);
		expect(publicApi.prefixRouteMap).toBe(prefixRouteMap);
		expect(publicApi.CORE_AUTH_TOKEN).toBe(CORE_AUTH_TOKEN);
		expect(publicApi.Schedule).toBe(Schedule);
		expect(publicApi.createWebServer).toBe(web.createWebServer);
		expect(publicApi.parseFormBody).toBe(web.parseFormBody);
		expect(publicApi.slugify).toBe(web.slugify);
		expect('wrapWebRegister' in publicApi).toBe(false);
		expect('wrapWebRegister' in web).toBe(false);
	});
});

describe('prefixRouteMap', () => {
	test('joins a prefix and paths with exactly one slash, keeping handlers', () => {
		const list = () => new Response('list');

		const show = () => new Response('show');

		expect(prefixRouteMap('/api/', { '/posts': list, 'posts/:id': show })).toEqual({
			'/api/posts': list,
			'/api/posts/:id': show,
		});
		expect(prefixRouteMap('', { health: 1 })).toEqual({ '/health': 1 });
		expect(prefixRouteMap('/v1', {})).toEqual({});
	});
});

describe('createDefaultMiddleware', () => {
	function dependenciesWithAuth(auth: { authenticate: () => unknown }): AppDependencies {
		const container = new ServiceContainer();

		container.set(CORE_AUTH_TOKEN, auth as never);

		return createMockDependencies(container);
	}

	test('runs request-id first, then authenticates through the container auth service', async () => {
		const [requestId, auth] = createDefaultMiddleware(
			dependenciesWithAuth({ authenticate: () => absentAuth }),
		);

		expect(requestId).toBe(requestIdMiddleware);
		assert.ok(auth);
		const response = await auth(new Request('http://example.test/'), async () => {
			return new Response('through');
		});

		expect(await response.text()).toBe('through');
	});

	test('rejects requests whose credentials the auth service reports as invalid', async () => {
		const [, auth] = createDefaultMiddleware(
			dependenciesWithAuth({ authenticate: () => invalidAuth('guest') }),
		);

		assert.ok(auth);
		await expect(
			auth(new Request('http://example.test/'), async () => new Response('unreachable')),
		).rejects.toBeInstanceOf(InvalidCredentialsError);
	});
});

describe('buildRoutes', () => {
	test('compiles the framework route map with JSON API fallbacks', async () => {
		const previous = process.env.FRONTEND_MODE;

		delete process.env.FRONTEND_MODE;

		try {
			const routes = buildRoutes(dependenciesForRoutes());

			const response = await routeHandler(
				routes,
				'/api/*',
			)(new Request('http://localhost/api/missing'));

			expect(response.status).toBe(404);
			expect(await response.json()).toEqual({ error: 'Not Found' });
		} finally {
			restoreEnvVar('FRONTEND_MODE', previous);
		}
	});
});

describe('createAppDependencies', () => {
	test('starts an application context and returns only its dependencies', async () => {
		const MARKER = createServiceToken<{ name: string }>('test.dependencies.marker');

		const provider: ServiceProvider = {
			name: 'test.marker',
			register: ({ container }) => {
				container.set(MARKER, { name: 'registered' });
			},
		};

		let owner: Application | undefined;

		const dependencies = await createAppDependencies(
			[
				...context
					.collectProviders([], process.env)
					.filter((core) => ['core.config', 'core.cache', 'core.storage'].includes(core.name)),
				provider,
			],
			{
				connection: 'main',
				definition: {
					providers: [],
					services: createDatabaseBindings({
						default: 'main',
						connections: { main: UNOPENED_POSTGRES },
					}),
				},
				onConstructed: ({ application }) => {
					owner = application;

					return undefined;
				},
			},
		);

		try {
			expect(dependencies.container.resolve(MARKER)).toEqual({ name: 'registered' });
			expect(typeof dependencies.invoke).toBe('function');
			expect(owner?.state.phase).toBe('ready');
		} finally {
			expect((await owner?.stop())?.successful).toBe(true);
		}
	});
});

/** The services the framework route map resolves, as in routeNotFoundFallbacks.test.ts. */
function dependenciesForRoutes(): AppDependencies {
	const dependencies = createMockDependencies(
		new ServiceContainer(),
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
