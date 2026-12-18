import { describe, expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import * as application from '@getstrata/bootstrap/application';
import * as cacheBindings from '@getstrata/bootstrap/bindings/cache';
import { CORE_AUTH_TOKEN } from '@getstrata/bootstrap/config';
import type { AppDependencies } from '@getstrata/bootstrap/contracts';
import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import * as discoverModules from '@getstrata/bootstrap/discoverModules';
import * as httpResponsePolicy from '@getstrata/bootstrap/httpResponsePolicy';
import { resolveMembershipService } from '@getstrata/bootstrap/membershipService';
import { createDefaultMiddleware } from '@getstrata/bootstrap/middleware';
import * as modules from '@getstrata/bootstrap/modules';
import { prefixRouteMap } from '@getstrata/bootstrap/prefixRouteMap';
import * as publicApi from '@getstrata/bootstrap/public-api';
import * as web from '@getstrata/bootstrap/web/index';
import { absentAuth, invalidAuth } from '@getstrata/core/auth/authOutcome';
import { resolveMembershipService as coreResolveMembershipService } from '@getstrata/core/auth/membershipService';
import { InvalidCredentialsError } from '@getstrata/core/errors/http';
import { requestIdMiddleware } from '@getstrata/core/http/middleware';
import { Schedule } from '@getstrata/core/scheduler/schedule';

import { createMockDependencies } from '../unit/testHelpers';

describe('bootstrap re-export modules', () => {
	test('thin re-export modules expose the source implementations', () => {
		expect(modules.createModuleDiscovery).toBe(discoverModules.createModuleDiscovery);
		expect(modules.ensureModulesLoaded).toBe(discoverModules.ensureModulesLoaded);
		expect(resolveMembershipService).toBe(coreResolveMembershipService);
	});

	test('the public API re-exports the same bindings as the modules that own them', () => {
		expect(publicApi.defineApp).toBe(application.defineApp);
		expect(publicApi.serveApplication).toBe(application.serveApplication);
		expect(publicApi.buildApplicationRoutes).toBe(application.buildApplicationRoutes);
		expect(publicApi.createCacheBindings).toBe(cacheBindings.createCacheBindings);
		expect(publicApi.resolveHttpResponsePolicy).toBe(httpResponsePolicy.resolveHttpResponsePolicy);
		for (const removed of [
			'createAppContext',
			'createAppDependencies',
			'collectProviders',
			'runProviderPhase',
			'createCoreProviders',
			'createStorageProvider',
			'createTracingProvider',
		]) {
			expect(removed in publicApi).toBe(false);
		}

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
