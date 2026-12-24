/** Installed public route collection and real HTTP precedence contract. */
import assert from 'node:assert/strict';

import type { InitializedAppContext } from '@getstrata/bootstrap';
import { buildModuleRoutes } from '@getstrata/bootstrap/buildModuleRoutes';
import type { AppModule } from '@getstrata/bootstrap/contracts';
import { mergeWebRoutes } from '@getstrata/bootstrap/createWebRoutes';
import { getRouteInventory } from '@getstrata/bootstrap/routePlan';
import { defineRoutes, get, post } from '@getstrata/bootstrap/routes';
import { createWebServer } from '@getstrata/bootstrap/web/server';
import type { Application } from '@getstrata/core/contracts/application';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';

const application: {
	createApp(options: {
		migrate: false;
		onConstructed(owner: Application): undefined;
	}): Promise<{ context: InitializedAppContext; application: Application }>;
} = await import(new URL('../bootstrap/createApp.ts', import.meta.url).href);
let owner: Application | undefined;
const failures: unknown[] = [];
let server: ReturnType<typeof createWebServer> | undefined;
try {
	const app = await application.createApp({
		migrate: false,
		onConstructed: (application) => {
			owner = application;
		},
	});
	const modules: AppModule[] = [
		{
			name: 'read',
			routes: defineRoutes({
				shared: get(
					'/shared',
					() => {
						assert.ok(currentRequestMeta().resolveCsrfToken?.());
						return new Response('read');
					},
					{ auth: 'guest', summary: 'Read contract' },
				),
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
	];
	const apiRoutes = buildModuleRoutes(app.context.dependencies, {
		apiPrefix: '/contracts/',
		modules,
	});
	const apiInventory = getRouteInventory(apiRoutes);
	const routes = mergeWebRoutes(app.context.dependencies, apiRoutes, {
		viewsEnabled: true,
		modules: [
			{
				name: 'owned-web',
				webRoutes: defineRoutes({
					web: get('/owned-web', () => new Response('web'), { auth: 'guest' }),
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
	const inventory = getRouteInventory(routes);
	assert.ok(Object.isFrozen(inventory));
	assert.equal(Object.getOwnPropertySymbols(routes).length, 1);
	assert.deepEqual(getRouteInventory(apiRoutes), apiInventory);
	assert.deepEqual(
		inventory.filter((route) => route.path === '/contracts/shared'),
		apiInventory,
	);
	assert.deepEqual(
		inventory.find((route) => route.path === '/owned-web' && route.method === 'GET')?.middleware,
		['global', 'web', 'csrf', 'token:denied', 'guest'],
	);
	assert.ok(inventory.some((route) => route.path === '/owned-page' && route.method === 'GET'));
	server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes });
	let csrfCookie = '';
	for (const [method, body] of [
		['GET', 'read'],
		['POST', 'write'],
	]) {
		const response: Response = await fetch(new URL('/contracts/shared', server.url), {
			method,
			headers:
				method === 'POST'
					? {
							cookie: csrfCookie,
							'x-csrf-token': decodeURIComponent(csrfCookie.slice(csrfCookie.indexOf('=') + 1)),
							origin: server.url.origin,
						}
					: {},
		});
		csrfCookie = response.headers.getSetCookie()[0]?.split(';')[0] ?? csrfCookie;
		assert.equal(await response.text(), body);
		assert.ok(response.headers.get('x-request-id'));
	}
	const head = await fetch(new URL('/contracts/shared', server.url), { method: 'HEAD' });
	assert.equal(head.status, 200);
	assert.equal(await head.text(), '');
	assert.ok(head.headers.get('x-request-id'));
	assert.deepEqual(
		getRouteInventory(apiRoutes).map(({ method, path, implicitHead, middleware, openApi }) => ({
			method,
			path,
			...(implicitHead ? { implicitHead } : {}),
			middleware,
			openApi,
		})),
		[
			{
				method: 'GET',
				path: '/contracts/shared',
				middleware: ['global', 'api', 'csrf', 'token:denied', 'guest', 'throttle:api'],
				openApi: { summary: 'Read contract' },
			},
			{
				method: 'POST',
				path: '/contracts/shared',
				middleware: ['global', 'api', 'csrf', 'token:denied', 'guest', 'throttle:api'],
				openApi: { summary: 'Write contract' },
			},
			{
				method: 'HEAD',
				implicitHead: true,
				path: '/contracts/shared',
				middleware: ['global', 'api', 'csrf', 'token:denied', 'guest', 'throttle:api'],
				openApi: { summary: 'Read contract' },
			},
		],
	);
	assert.equal(await (await fetch(new URL('/owned-web', server.url))).text(), 'web');
	const page = await fetch(new URL('/owned-page', server.url));
	assert.equal(page.status, 200);
	assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
	assert.equal(await page.text(), '<!doctype html><p>Owned page</p>');
	const before = getRouteInventory(routes);
	assert.throws(
		() =>
			buildModuleRoutes(app.context.dependencies, {
				apiPrefix: '/contracts/',
				modules: [
					...modules,
					{
						name: 'duplicate',
						routes: defineRoutes({ shared: get('/shared', () => new Response('duplicate')) }),
					},
				],
			}),
		/Duplicate route/,
	);
	assert.deepEqual(
		getRouteInventory(routes),
		before,
		'Invalid plans must not change an existing owned inventory.',
	);
	await server.stop(true);
	server = undefined;
	console.log(
		'PASS mixed installed API/page/web entry composition preserves owned inventory and native HTTP methods',
	);
} catch (error) {
	failures.push(error);
} finally {
	try {
		await server?.stop(true);
	} catch (error) {
		failures.push(error);
	}
	if (owner) {
		try {
			assert.ok((await owner.stop()).successful);
		} catch (error) {
			failures.push(error);
		}
	}
}
if (failures.length === 1) throw failures[0];
if (failures.length > 1) throw new AggregateError(failures, 'Route consumer and cleanup failed');
