import { getRouteInventory } from '#bootstrap/routeCompiler';

import { compileMap } from '../helpers/compileRoutes';

const routes = compileMap({ '/example': { GET: () => new Response() } });

const inventory = getRouteInventory(routes);

// @ts-expect-error Inventories are immutable snapshots.
inventory.push({ method: 'POST', path: '/injected' });
const route = inventory[0];

if (route) {
	if (route.record) {
		// @ts-expect-error The record is immutable too.
		route.record.csrf = false;
	}

	// @ts-expect-error Route identity cannot be changed after compilation.
	route.path = '/changed';
}
