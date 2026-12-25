import { expect, test } from 'bun:test';

import {
	createHealthProbeRuntime,
	createHealthRoutes,
	type HealthProbeRuntime,
} from '../../src/bootstrap/health';
import { ServiceContainer } from '../../src/core/contracts/container';

import { createMockDependencies } from './testHelpers';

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
		extra: async () => ({ privateProbe: 'must not escape' }),
		stop() {},
		drain: async () => {},
		close: async () => {
			closed++;
		},
	};

	const routes = createHealthRoutes(createMockDependencies(new ServiceContainer()), {
		probes,
		pingOnHealth: true,
	});

	try {
		const response = await routes['/health'](
			new Request('https://health.invalid/', {
				signal: AbortSignal.abort(new Error('caller left')),
			}),
		);

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			status: 'error',
			checks: { database: 'error', redis: 'error', schema: 'error' },
		});
		expect(reads).toBe(1);
		expect(closed).toBe(0);
	} finally {
		await routes.close();
	}
	expect(closed).toBe(1);
});

for (const closeFails of [false, true]) {
	const name = `health closes a client acquired during shutdown (close failure: ${closeFails})`;

	test(name, async () => {
		let runtime: HealthProbeRuntime | undefined;

		let closes = 0;

		let pings = 0;

		const failure = new Error('native close failed');

		runtime = createHealthProbeRuntime({
			invoke: async () => {
				throw new Error('database unavailable');
			},
			redisUrl: 'redis://fixture.invalid',
			createRedisClient: () => {
				runtime?.stop();

				return {
					ping: async () => {
						pings++;

						return 'PONG';
					},
					close() {
						closes++;

						if (closeFails) {
							throw failure;
						}
					},
				};
			},
		});

		const result = await runtime.check();

		expect(result.ready).toBe(false);
		expect(result.checks.redis).toBe('error');
		expect(pings).toBe(0);
		expect(closes).toBe(1);
		expect(runtime.available()).toBe(false);

		if (closeFails) {
			await expect(runtime.close()).rejects.toBe(failure);
		} else {
			await runtime.close();
		}

		expect(closes).toBe(1);
	});
}
