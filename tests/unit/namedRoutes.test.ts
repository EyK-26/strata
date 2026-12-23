import { expect, test } from 'bun:test';

import { CORE_ABILITY_CHECKER_TOKEN } from '@getstrata/bootstrap/config';
import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHttpKernel } from '@getstrata/bootstrap/httpKernel';
import { defineRoutes, getRouteInventory } from '@getstrata/bootstrap/routePlan';
import { routeHandler } from '@getstrata/bootstrap/testing';
import type { Middleware } from '@getstrata/core/http/middleware';
import { generateOpenApiSpec } from '@getstrata/core/openapi/generator';

import { createMockDependencies } from './testHelpers';

test('route groups bind one immutable inventory and encode local URLs', () => {
	const defs = {
		list: { path: '/items', method: 'GET' },
		store: { path: '/items', method: 'POST' },
		show: { path: '/items/:id/:slug', method: 'GET' },
	} as const;

	const routes = defineRoutes(defs, '/staff');

	expect(routes.url('list')).toBe('/staff/items');
	expect(routes.url('show', { id: 12, slug: 'a b?#' })).toBe('/staff/items/12/a%20b%3F%23');
	expect(routes.redirect('show', { id: 0, slug: 'abc' }).headers.get('location')).toBe(
		'/staff/items/0/abc',
	);
	const handler = () => new Response('ok');

	const container = new ServiceContainer();

	container.set(CORE_ABILITY_CHECKER_TOKEN, {
		tokenCan: () => false,
		requireAbility: () => {
			throw new Error('Denied');
		},
	});
	const kernel = createHttpKernel(createMockDependencies(container));

	const compiled = routes.group(
		kernel,
		{
			list: handler,
			store: { handle: handler, options: { ability: 'items:create' } },
			show: handler,
		},
		{ auth: 'required' },
	);

	expect(
		getRouteInventory(compiled)
			.map((entry) => entry.method)
			.sort(),
	).toEqual(['GET', 'GET', 'HEAD', 'HEAD', 'POST']);
	const inherited = defineRoutes({
		items: {
			options: { ability: 'items:view' },
			routes: { show: { method: 'GET', path: '/items/:id' } },
		},
	}).group(kernel, { 'items.show': handler });

	const inventory = getRouteInventory(inherited);

	expect(inventory.map((r) => r.method).sort()).toEqual(['GET', 'HEAD']);
	for (const item of inventory) {
		expect(item.middleware).toContain('ability:items:view');
		expect(item.middleware).toContain('authenticated');
		expect(item.middleware).not.toContain('token:denied');
	}

	expect(defineRoutes({ home: { path: '/', method: 'GET' } }).url('home')).toBe('/');
	for (const slug of ['', '.', '..', 'a/b', 'a\\b', 'a\n']) {
		expect(() => routes.url('show', { id: 0, slug })).toThrow();
	}

	// @ts-expect-error a route with parameters cannot be called without them
	expect(() => routes.url('show')).toThrow('Missing');
	// @ts-expect-error reject extra keys on a typed URL
	expect(() => routes.url('show', { id: 2, slug: 'abc', extra: 1 })).toThrow('Unexpected');
	// @ts-expect-error an unknown name cannot be requested
	expect(() => routes.url('missing')).toThrow('Unknown');
	// @ts-expect-error all named routes must be handled
	expect(() => routes.group(kernel, {})).toThrow('Missing');
});
test('refuse ambiguous patterns before service startup', () => {
	for (const path of ['//host', '../', '/:id/:id', '/./a', '/:', '/a?b', '/../']) {
		expect(() => defineRoutes({ root: { path, method: 'GET' } })).toThrow();
	}

	expect(() => defineRoutes({}, '//host')).toThrow('prefix');
	expect(() =>
		defineRoutes({ first: { path: '/:x', method: 'GET' }, second: { path: '/:y', method: 'GET' } }),
	).toThrow('Duplicate');
});

test('group root uses the exact prefix without a trailing empty segment', () => {
	const home = { home: { path: '/', method: 'GET' } } as const;

	expect(defineRoutes(home, '/staff').url('home')).toBe('/staff');
	expect(defineRoutes(home).url('home')).toBe('/');
});

const index = { method: 'GET', path: '/' } as const;

const ok = () => new Response('ok');

test('nested names, parameters, policies and middleware compose once without leaking to siblings', async () => {
	const events: string[] = [];

	const trace =
		(label: string): Middleware =>
		async (_, next) => {
			events.push(label);
			const response = await next();

			events.push(`-${label}`);

			return response;
		};

	const outer = [trace('projects')];

	const links = defineRoutes(
		{
			home: index,
			projects: {
				prefix: '/projects/:project',
				options: { middleware: outer },
				routes: {
					index,
					tasks: {
						prefix: '/tasks',
						options: { middleware: [trace('tasks')] },
						routes: {
							show: { method: 'GET', path: '/:task' },
						},
					},
				},
			},
		},
		'/api',
	);

	outer.push(trace('late'));
	const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

	const routes = links.group(
		kernel,
		{
			home: ok,
			'projects.index': ok,
			'projects.tasks.show': {
				handle: () => {
					events.push('handler');

					return ok();
				},
				options: { middleware: [trace('detail')], openApi: { summary: 'Read a project task' } },
			},
		},
		{ middleware: [trace('root')] },
	);

	const location = links.redirect('projects.tasks.show', { project: 12, task: 'a ?' });

	expect(location.status).toBe(303);
	expect(location.headers.get('location')).toBe('/api/projects/12/tasks/a%20%3F');
	expect(links.url('projects.index', { project: 12 })).toBe('/api/projects/12');
	expect(links.url('home')).toBe('/api');
	expect(
		generateOpenApiSpec(getRouteInventory(routes)).paths['/api/projects/{project}/tasks/{task}']
			?.get,
	).toMatchObject({ summary: 'Read a project task' });

	async function call(path: string, url: string) {
		events.length = 0;
		const response = await routeHandler(routes, path)(new Request(`http://example.test${url}`));

		expect(await response.text()).toBe('ok');

		return events;
	}

	expect(await call('/api/projects/:project/tasks/:task', '/api/projects/12/tasks/13')).toEqual([
		'root',
		'projects',
		'tasks',
		'detail',
		'handler',
		'-detail',
		'-tasks',
		'-projects',
		'-root',
	]);
	expect(await call('/api/projects/:project', '/api/projects/12')).toEqual([
		'root',
		'projects',
		'-projects',
		'-root',
	]);
	expect(await call('/api', '/api')).toEqual(['root', '-root']);

	// @ts-expect-error a parent path supplies a required parameter
	expect(() => links.url('projects.tasks.show', { task: 1 })).toThrow('Missing');
	// @ts-expect-error leaf names require their namespace
	expect(() => links.url('tasks.show')).toThrow('Unknown');
	// @ts-expect-error missing nested endpoint
	expect(() => links.group(kernel, { home: ok, 'projects.index': ok })).toThrow('Missing');
});

test('reject conflicting group declarations and ambiguous templates', () => {
	const routes = { index };

	for (const prefix of ['items', '/items/', '/../items']) {
		expect(() => defineRoutes({ items: { prefix, routes } })).toThrow();
	}

	// @ts-expect-error a group cannot also declare a method and path
	expect(() => defineRoutes({ items: { routes, ...index } })).toThrow('declaration');
	expect(() =>
		defineRoutes({ items: { routes }, 'items.index': { method: 'POST', path: '/other' } }),
	).toThrow('duplicate route name');
	expect(() =>
		defineRoutes({ items: { prefix: '/:id', routes: { item: { method: 'GET', path: '/:id' } } } }),
	).toThrow('Duplicate route parameter');
	const cyclic: Record<string, { routes: typeof cyclic }> = {};

	cyclic.loop = { routes: cyclic };
	expect(() => defineRoutes(cyclic)).toThrow('Cyclic');
	const ambiguous = defineRoutes({
		items: { prefix: '/:id', routes },
		store: { method: 'POST', path: '/:item' },
	});

	const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

	expect(() => ambiguous.group(kernel, { 'items.index': ok, store: ok })).toThrow(
		'Ambiguous route parameter names',
	);
});

test('route defaults cannot silently change access or surface at another level', () => {
	const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

	const routes = { index };

	const protectedRoutes = defineRoutes({
		ops: { routes, options: { auth: 'verified', admin: true, surface: 'web', ability: 'manage' } },
	});

	const actions = { 'ops.index': ok };

	expect(() => protectedRoutes.group(kernel, actions, { auth: 'guest' })).toThrow('authentication');
	expect(() => protectedRoutes.group(kernel, actions, { surface: 'api' })).toThrow('surface');
	expect(() => protectedRoutes.group(kernel, actions, { ability: 'view' })).toThrow('ability');
	expect(() =>
		protectedRoutes.group(kernel, { 'ops.index': { handle: ok, options: { admin: false } } }),
	).toThrow('admin');
	expect(() =>
		protectedRoutes.group(kernel, { 'ops.index': { handle: ok, options: { auth: 'required' } } }),
	).toThrow('authentication');
	const options = { auth: 'required', csrf: 'exempt' } as const;

	expect(() => defineRoutes({ ops: { routes, options } })).toThrow('Unsupported');
	expect(() => defineRoutes({ ops: { routes, options: { auth: 'guest', admin: true } } })).toThrow(
		'Guest',
	);
	const reads = defineRoutes({ posts: { routes, options: { auth: 'public-read' } } });

	expect(() =>
		reads.group(kernel, { 'posts.index': { handle: ok, options: { allowAnonymous: true } } }),
	).toThrow('public-read');
});

test('group policies validate the same options snapshot that the kernel receives', () => {
	const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

	const routes = defineRoutes({ staff: { routes: { index }, options: { auth: 'required' } } });

	let reads = 0;

	const compiled = routes.group(kernel, {
		'staff.index': {
			handle: ok,
			options: {
				get auth(): 'guest' | undefined {
					return reads++ ? 'guest' : undefined;
				},
			},
		},
	});

	expect(reads).toBe(1);
	expect(getRouteInventory(compiled)[0]?.middleware).toContain('authenticated');
	const wrapped = kernel.route(ok, { auth: 'guest' });

	expect(() => routes.group(kernel, { 'staff.index': wrapped })).toThrow('unwrapped handler');
});

test('only concrete names collide, regardless of declaration order', () => {
	const flat = { 'error.client': index };

	const nested = {
		error: { routes: { client: { routes: { 403: { method: 'GET', path: '/403' } } } } },
	} as const;

	expect(defineRoutes({ ...flat, ...nested }).url('error.client.403')).toBe('/403');
	expect(defineRoutes({ ...nested, ...flat }).url('error.client')).toBe('/');
});
