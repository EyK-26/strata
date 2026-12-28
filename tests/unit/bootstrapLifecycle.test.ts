import { expect, test } from 'bun:test';

import { createHealthRoutes, type HealthProbeRuntime } from '../../src/bootstrap/health';

test('an already-aborted health waiter cannot expose healthy probe metadata', async () => {
	let reads = 0;

	let closed = 0;

	const probes: HealthProbeRuntime = {
		hasSchema: true,
		available: () => true,
		check: async () => {
			reads++;

			return { ready: true, checks: { database: 'ok' } };
		},
		schema: async () => true,
		schemaReport: async () => ({ ok: true }),
		stop() {},
		drain: async () => {},
		close: async () => {
			closed++;
		},
	};

	const routes = createHealthRoutes(probes, { debug: true });

	const response = await routes['/ready'](
		new Request('https://health.invalid/ready', {
			signal: AbortSignal.abort(new Error('caller left')),
		}),
	);

	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({
		status: 'not_ready',
		checks: { database: 'error', redis: 'error', schema: 'error' },
	});
	expect(reads).toBe(1);
	// They belong to the application, which closes them.
	expect(closed).toBe(0);
});
