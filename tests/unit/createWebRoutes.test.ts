import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
	CORE_AUTH_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_QUEUE_TOKEN,
} from '@getstrata/bootstrap/config';
import type { AppDependencies, AppRouteMap } from '@getstrata/bootstrap/contracts';
import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createWebRoutes, mergeWebRoutes } from '@getstrata/bootstrap/createWebRoutes';
import { getRouteInventory } from '@getstrata/bootstrap/routePlan';
import { routeHandler } from '@getstrata/bootstrap/testing';
import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import { PolicyGate } from '@getstrata/core/auth/policy';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import { CORE_ABILITY_CHECKER_TOKEN } from '@getstrata/core/contracts/serviceTokens';

import { guestGuardOptions } from '../helpers/devAuthHeaders';
import { inlineQueue } from '../helpers/inlineQueue';

import { createMockDependencies } from './testHelpers';

const PUBLIC_ASSETS_DIR = join(process.cwd(), 'public/assets');

function createTestDependencies(): AppDependencies {
	const container = new ServiceContainer();

	const dependencies = createMockDependencies(
		container,
		new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
		undefined,
		undefined,
		{ features: undefined },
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

describe('createWebRoutes', () => {
	beforeEach(async () => {
		await mkdir(PUBLIC_ASSETS_DIR, { recursive: true });
	});

	afterEach(async () => {
		await rm(join(PUBLIC_ASSETS_DIR, 'coverage-test.css'), { force: true });
	});

	test('serves static assets from public/', async () => {
		await writeFile(join(PUBLIC_ASSETS_DIR, 'coverage-test.css'), 'body { color: black; }');

		const routes = createWebRoutes(createTestDependencies(), { modules: [] });

		const handler = routeHandler(routes, '/assets/*');

		const before = getRouteInventory(routes);

		const response = await handler(new Request('http://localhost/assets/coverage-test.css'));

		expect(getRouteInventory(routes)).toEqual(before);
		// Assets are read-only: GET and HEAD, never writes or TRACE.
		expect(before).toEqual([
			{ method: 'GET', path: '/assets/*', middleware: [] },
			{ method: 'HEAD', path: '/assets/*', middleware: [] },
		]);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe('body { color: black; }');
	});

	test('returns 404 HTML for missing assets', async () => {
		const routes = createWebRoutes(createTestDependencies(), { modules: [] });

		const response = await routeHandler(
			routes,
			'/assets/*',
		)(new Request('http://localhost/assets/missing.css'));

		expect(response.status).toBe(404);
		const html = await response.text();

		expect(html).toContain('<!doctype html>');
		expect(html).toContain('href="/assets/app.css"');
		expect(html).toContain('Not Found');
	});
});

describe('mergeWebRoutes', () => {
	test('returns api routes unchanged when views are disabled', () => {
		const apiRoutes: AppRouteMap = {
			'/health': {
				GET: async () => Response.json({ ok: true }),
			},
		};

		expect(mergeWebRoutes(createTestDependencies(), apiRoutes, { modules: [] })).toBe(apiRoutes);
	});

	test('merges web asset routes ahead of api routes when views are enabled', () => {
		const apiRoutes: AppRouteMap = {
			'/health': {
				GET: async () => Response.json({ ok: true }),
			},
		};

		const merged = mergeWebRoutes(createTestDependencies(), apiRoutes, { viewsEnabled: true });

		expect(merged['/assets/*']).toBeDefined();
		expect(merged['/health']).toBeDefined();
	});
	test('rejects an application handler colliding with the public asset route', () => {
		const existing = { '/assets/*': async () => new Response('module') };

		expect(() =>
			mergeWebRoutes(createTestDependencies(), existing, { viewsEnabled: true }),
		).toThrow('Duplicate route');
	});

	test('API and module web methods compose without losing operations', () => {
		const apiRoute = { GET: () => new Response('api') };

		const merged = mergeWebRoutes(
			createTestDependencies(),
			{ '/shared': apiRoute },
			{
				viewsEnabled: true,
				modules: [
					{ name: 'web', webRoutes: () => ({ '/shared': { POST: () => new Response('web') } }) },
				],
			},
		);

		expect(Object.keys(merged['/shared'] ?? {})).toEqual(['POST', 'GET']);
		expect(merged['/shared']).toHaveProperty('GET', apiRoute.GET);
	});
});
