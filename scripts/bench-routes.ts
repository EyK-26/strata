import assert from 'node:assert/strict';

import { createWebServer } from '@getstrata/bootstrap/web/server';

import { compileRouteMap, composeRouteMaps } from '../src/bootstrap/routeCompiler';

// Exercise transport registration as well as the framework compiler. Timing only
// the declarations misses the cost of handing every callback to the native router.
async function measure(size: number) {
	const get = (request: Request) => Response.json(Reflect.get(request, 'params'));

	const declarations = Object.fromEntries(
		Array.from({ length: size }, (_, i) => [`/api/bench/r${i}/:id`, { GET: get }]),
	);

	const start = performance.now();

	const routes = composeRouteMaps(
		{ name: 'bench', routes: compileRouteMap(declarations) },
		{ name: 'health', routes: { '/health': get } },
	);

	const compiled = performance.now();

	const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes });

	const ready = performance.now();

	try {
		const response = await fetch(new URL(`/api/bench/r${size - 1}/42`, server.url));

		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { id: '42' });

		return {
			size,
			compilerMs: compiled - start,
			transportMs: ready - compiled,
			readyMs: ready - start,
		};
	} finally {
		await server.stop(true);
	}
}

await measure(50);
for (const size of [100, 1000, 5000, 8000]) {
	const results = [];

	for (let trial = 0; trial < 3; trial++) {
		results.push(await measure(size));
	}

	const median = results.sort((a, b) => a.readyMs - b.readyMs)[1];

	assert(median);
	console.log(JSON.stringify(median));
	// Conservative ceiling for a shared runner. A return to individual callback
	// registration takes several seconds at 5,000 routes even on an idle host.
	assert(median.readyMs < Math.max(250, size / 4), 'Route startup exceeded the reference budget');
}
