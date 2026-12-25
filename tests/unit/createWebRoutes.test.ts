import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	CORE_AUTH_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_QUEUE_TOKEN,
} from '@getstrata/bootstrap/config';
import type { AppDependencies, AppRouteMap } from '@getstrata/bootstrap/contracts';
import { createWebRoutes, mergeWebRoutes } from '@getstrata/bootstrap/createWebRoutes';
import { getRouteInventory } from '@getstrata/bootstrap/routePlan';
import { defineRoutes, post } from '@getstrata/bootstrap/routes';
import { routeHandler } from '@getstrata/bootstrap/testing';
import { createWebServer } from '@getstrata/bootstrap/web/server';
import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import { PolicyGate } from '@getstrata/core/auth/policy';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import { CORE_ABILITY_CHECKER_TOKEN } from '@getstrata/core/contracts/serviceTokens';

import { ServiceContainer } from '../../src/core/contracts/container';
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
			{ method: 'HEAD', path: '/assets/*', middleware: [], implicitHead: true },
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
		expect(html).not.toContain('href="/assets/app.css"');
		expect(html).toContain('Not Found');
	});
});

test('native public files revalidate and internal or external hidden files stay private', async () => {
	const fixture = await mkdtemp(join(tmpdir(), 'strata-public-'));

	const root = join(fixture, 'public');

	await mkdir(join(root, 'assets'), { recursive: true });
	await writeFile(join(root, 'robots.txt'), 'User-agent: *');
	await writeFile(join(root, 'assets/.local'), 'local fixture');
	await writeFile(join(fixture, 'private.txt'), 'outside fixture');
	await symlink(join(fixture, 'private.txt'), join(root, 'assets/link.txt'));
	const server = createWebServer({ port: 0, publicDir: root, native: { hostname: '127.0.0.1' } });

	try {
		const robots = await fetch(new URL('/robots.txt', server.url));

		expect(await robots.text()).toBe('User-agent: *');
		expect(robots.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
		const etag = robots.headers.get('ETag');

		if (!etag) {
			throw new Error('Public asset has no validator');
		}

		const conditional = await fetch(new URL('/robots.txt', server.url), {
			headers: { 'If-None-Match': etag },
		});

		expect(conditional.status).toBe(304);
		expect(conditional.headers.get('Cache-Control')).toBe(robots.headers.get('Cache-Control'));

		for (const path of ['/assets/%2elocal', '/assets/link.txt']) {
			const response = await fetch(new URL(path, server.url));

			expect(response.status).toBe(404);
			await response.body?.cancel();
		}
	} finally {
		await server.stop(true);
		await rm(fixture, { recursive: true, force: true });
	}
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
					{
						name: 'web',
						webRoutes: defineRoutes({ shared: post('/shared', () => new Response('web')) }),
					},
				],
			},
		);

		expect(Object.keys(merged['/shared'] ?? {})).toEqual(['POST', 'GET']);
		expect(merged['/shared']).toHaveProperty('GET', apiRoute.GET);
	});
});
