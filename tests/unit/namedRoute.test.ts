/** What a page is told about a route it names. */
import { expect, test } from 'bun:test';

import { namedRoute, registerRoute } from '../../src/bootstrap/router/registry';

test('is the first declared verb and the path of the route', () => {
	const application = {};

	const route = { path: '/notes/:id', routes: {}, source: 'web routes' };

	registerRoute(application, 'notes.update', {
		...route,
		signed: false,
		methods: ['PUT', 'PATCH'],
	});
	registerRoute(application, 'assets', { ...route, signed: false, methods: [] });

	expect(namedRoute(application, 'notes.update')).toEqual(['PUT', '/notes/:id']);
	expect(namedRoute(application, 'assets')).toBeUndefined();
	expect(namedRoute(application, 'missing')).toBeUndefined();
	expect(namedRoute({}, 'notes.update')).toBeUndefined();
});
