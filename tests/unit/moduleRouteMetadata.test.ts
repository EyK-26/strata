import { expect, test } from 'bun:test';

import { getRouteInventory } from '#bootstrap/routeCompiler';
import { generateOpenApiSpec } from '#core/openapi/generator';

import { compileMap, compileMaps } from '../helpers/compileRoutes';

test('route inventory requires compiled input and omits unsupported OpenAPI methods', () => {
	expect(() => getRouteInventory({})).toThrow('Route map has not been compiled');
	const routes = [
		{ method: 'CONNECT', path: '/transport', middleware: [] },
		{ method: 'GET', path: '/application', middleware: [] },
	];

	const { paths } = generateOpenApiSpec(routes);

	expect(paths).not.toHaveProperty('/transport');
	expect(paths).toHaveProperty('/application');
});

test('route plans preserve plain handlers and normalize executable method maps', () => {
	const plain = () => Response.json({ plain: true });

	const methods = {
		get: () => new Response('read'),
		POST: () => new Response('write', { status: 201 }),
	};

	const result = compileMap(
		{ '/plain': plain, '/methods': methods },
		{
			metadata: {
				'/plain': { GET: { summary: 'Plain contract' } },
				'/methods': { GET: { summary: 'Read contract' }, POST: { summary: 'Write contract' } },
			},
		},
	);

	expect(result['/plain']).toBe(plain);
	expect(result['/methods']).toEqual({ GET: methods.get, POST: methods.POST });
	expect(Object.keys(methods)).toEqual(['get', 'POST']);
	expect(getRouteInventory(result)).toEqual([
		{ method: 'GET', path: '/methods', middleware: [], openApi: { summary: 'Read contract' } },
		{ method: 'POST', path: '/methods', middleware: [], openApi: { summary: 'Write contract' } },
		{
			method: 'HEAD',
			path: '/methods',
			implicitHead: true,
			middleware: [],
			openApi: { summary: 'Read contract' },
		},
		{ method: 'GET', path: '/plain', middleware: [], openApi: { summary: 'Plain contract' } },
		{
			method: 'HEAD',
			path: '/plain',
			implicitHead: true,
			middleware: [],
			openApi: { summary: 'Plain contract' },
		},
	]);
});

test("independent route maps cannot overwrite another application's metadata", () => {
	const first = compileMap(
		{ '/shared': { GET: () => new Response('one') } },
		{ metadata: { '/shared': { GET: { summary: 'First' } } } },
	);

	const before = getRouteInventory(first);

	const second = compileMap(
		{ '/shared': { GET: () => new Response('two') } },
		{ metadata: { '/shared': { GET: { summary: 'Second' } } } },
	);

	expect(getRouteInventory(first)).toBe(before);
	expect(getRouteInventory(second).map((route) => route.openApi?.summary)).toEqual([
		'Second',
		'Second',
	]);
	expect(() => compileMaps(first, second)).toThrow('Duplicate route');
	expect(getRouteInventory(first)).toBe(before);
});

test('route plans lower static responses to supported methods', () => {
	const response = new Response('static');

	const result = compileMap({ '/static': response });

	expect(Object.keys(result['/static'] as object)).toEqual([
		'GET',
		'HEAD',
		'POST',
		'PUT',
		'DELETE',
		'PATCH',
		'OPTIONS',
	]);
	expect(getRouteInventory(result).map((route) => route.method)).toEqual([
		'GET',
		'HEAD',
		'POST',
		'PUT',
		'DELETE',
		'PATCH',
		'OPTIONS',
	]);
});

test('the inventory belongs to the compiled map, which is frozen and leaves its input alone', () => {
	const input = { '/plain': () => new Response('ok') };

	const result = compileMap(input);

	expect(Object.isFrozen(input)).toBe(false);
	expect(Reflect.ownKeys(result)).toEqual(['/plain']);
	expect(Object.isFrozen(result)).toBe(true);
	expect(getRouteInventory(result)).toHaveLength(2);
	expect(() => getRouteInventory({ ...result })).toThrow('not been compiled');
});
