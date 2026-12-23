import { expect, test } from 'bun:test';

import { CORE_ABILITY_CHECKER_TOKEN } from '@getstrata/bootstrap/config';
import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHttpKernel } from '@getstrata/bootstrap/httpKernel';
import { defineRoutes, getRouteInventory } from '@getstrata/bootstrap/routePlan';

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
