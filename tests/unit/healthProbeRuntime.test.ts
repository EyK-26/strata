import { expect, test } from 'bun:test';

import {
	checkRedis,
	createHealthProbeBindings,
	createHealthProbeRuntime,
	createHealthRoutes,
} from '@getstrata/bootstrap/health';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';

import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { ServiceContainer } from '../../src/core/contracts/container';
import { bounded, deferred, pending } from '../fixtures/applicationOwnershipSupport';
import { runtimeSettings } from '../helpers/runtimeSettings';

import { createMockDependencies } from './testHelpers';

function invocation(execute: (signal?: AbortSignal) => Promise<void>): PersistenceInvocation {
	return async (envelope, work) =>
		work({
			database: {
				execute: async () => {
					await execute(envelope.signal);

					return [];
				},
			},
		} as never);
}

function dependencies(invoke: PersistenceInvocation, debug = true) {
	const container = new ServiceContainer();

	const config = runtimeSettings();

	config.debug = debug;
	config.redisUrl = '';
	container.set(APPLICATION_SETTINGS, config);

	return createMockDependencies(container, undefined, undefined, invoke);
}

test('routes coalesce shared checks, reuse one owned Redis client and cache bounded results', async () => {
	const entered = deferred(),
		release = deferred();

	let queries = 0,
		pings = 0,
		clients = 0,
		closes = 0,
		schemas = 0,
		extras = 0;

	const invoke = invocation(async () => {
		queries++;
		entered.resolve();
		await release.promise;
	});

	const options = {
		invoke,
		redisUrl: 'redis://owner-a.test',
		timeoutMs: 5000,
		intervalMs: 60_000,
		createRedisClient: (url: string) => {
			expect(url).toBe('redis://owner-a.test');
			clients++;

			return {
				async ping() {
					pings++;

					return 'PONG';
				},
				close() {
					closes++;
				},
			};
		},
		schemaCheck: async () => {
			schemas++;
			await release.promise;

			return true;
		},
		extra: async () => {
			extras++;

			return { owner: 'a' };
		},
	};

	const probes = createHealthProbeRuntime(options);

	options.redisUrl = 'redis://changed.test';
	options.timeoutMs = 1;
	const routes = createHealthRoutes(dependencies(invoke), { probes, pingOnHealth: true });

	const responses = [...Array.from({ length: 20 }, () => routes['/ready']()), routes['/health']()];

	try {
		await bounded(entered.promise);
		expect(queries).toBe(1);
		release.resolve();
		const replies = await Promise.all(responses);

		expect(replies.every((response) => response.status === 200)).toBe(true);
		expect(await replies.at(-1)?.json()).toEqual({
			status: 'ok',
			checks: { database: 'ok', redis: 'ok', schema: 'ok' },
			owner: 'a',
		});
		expect(Object.keys(routes)).toEqual(['/live', '/health', '/ready']);
		expect((await routes['/ready']()).headers.get('cache-control')).toBe('no-store');
		expect([queries, pings, clients, schemas, extras]).toEqual([1, 1, 1, 1, 1]);
		const first = routes.close();

		expect(routes.close()).toBe(first);
		await first;
		expect(closes).toBe(1);
		expect((await routes['/ready']()).status).toBe(503);
	} finally {
		release.resolve();
		await probes.close();
	}
});

test('expired checks recover without replacing the application Redis client', async () => {
	let healthy = false,
		calls = 0,
		clients = 0,
		closes = 0;

	const probes = createHealthProbeRuntime({
		invoke: invocation(async () => {}),
		redisUrl: 'redis://fixture.test',
		intervalMs: 5,
		createRedisClient: () => {
			clients++;

			return {
				async ping() {
					calls++;

					if (!healthy) {
						throw new Error('unavailable');
					}

					return 'PONG';
				},
				close() {
					closes++;
				},
			};
		},
	});

	try {
		expect((await probes.check()).ready).toBe(false);
		healthy = true;
		await Bun.sleep(15);
		expect((await probes.check()).ready).toBe(true);
		expect([clients, calls]).toEqual([1, 2]);
	} finally {
		await probes.close();
	}
	expect(closes).toBe(1);
});

test('a timed-out producer stays owned and cannot be amplified or publish late success', async () => {
	const entered = deferred(),
		release = deferred();

	let calls = 0;

	let acquisition: AbortSignal | undefined;

	const probes = createHealthProbeRuntime({
		invoke: invocation(async (signal) => {
			calls++;
			acquisition = signal;
			entered.resolve();
			await release.promise;
		}),
		redisUrl: 'redis://fixture.test',
		createRedisClient: () => {
			throw new Error('constructor failed');
		},
		timeoutMs: 20,
		intervalMs: 5,
	});

	try {
		const checking = probes.check();

		await bounded(entered.promise);
		expect((await bounded(checking)).ready).toBe(false);
		expect(acquisition?.aborted).toBe(true);
		await Bun.sleep(15);
		await Promise.all(Array.from({ length: 20 }, () => probes.check()));
		expect(calls).toBe(1);
		const closing = probes.close();

		await pending(closing);
		release.resolve();
		await bounded(closing);
		expect((await probes.check()).ready).toBe(false);
	} finally {
		release.resolve();
		await probes.close();
	}
});

test('a cancelled HTTP waiter leaves the shared probe available to another caller', async () => {
	const entered = deferred(),
		release = deferred();

	let calls = 0;

	let sharedSignal: AbortSignal | undefined;

	const invoke = invocation(async (signal) => {
		calls++;
		sharedSignal = signal;
		entered.resolve();
		await release.promise;
	});

	const probes = createHealthProbeRuntime({ invoke, timeoutMs: 5000 });

	const routes = createHealthRoutes(dependencies(invoke, false), { probes });

	const controller = new AbortController();

	const cancelled = routes['/ready'](
		new Request('http://localhost/ready', {
			signal: controller.signal,
		}),
	);

	const other = routes['/ready']();

	try {
		await bounded(entered.promise);
		controller.abort();
		expect((await bounded(cancelled)).status).toBe(503);
		expect(sharedSignal?.aborted).toBe(false);
		release.resolve();
		expect((await bounded(other)).status).toBe(200);
		expect(calls).toBe(1);
		const alreadyCancelled = await routes['/ready'](
			new Request('http://localhost/ready', {
				signal: controller.signal,
			}),
		);

		expect(alreadyCancelled.status).toBe(503);
		expect(calls).toBe(1);
	} finally {
		release.resolve();
		await probes.close();
	}
});

test('schema and metadata deadlines run concurrently and errors remain private', async () => {
	const release = deferred();

	let schemaSignal: AbortSignal | undefined;

	let extraSignal: AbortSignal | undefined;

	const invoke = invocation(async () => {});

	const probes = createHealthProbeRuntime({
		invoke,
		timeoutMs: 20,
		schemaCheck: async (signal) => {
			schemaSignal = signal;
			await release.promise;

			return true;
		},
		extra: async (signal) => {
			extraSignal = signal;
			await release.promise;

			throw new Error('private data');
		},
	});

	const routes = createHealthRoutes(dependencies(invoke, false), { probes, pingOnHealth: true });

	try {
		const health = routes['/health']();

		expect((await bounded(routes['/ready']())).status).toBe(503);
		expect(routes['/live']().status).toBe(200);
		const response = await bounded(health);

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			status: 'error',
			checks: { database: 'ok', redis: 'skipped', schema: 'error' },
		});
		expect(schemaSignal?.aborted).toBe(true);
		expect(extraSignal?.aborted).toBe(true);
	} finally {
		release.resolve();
		await probes.close();
	}
});

test('probe configuration and pre-aborted owners cannot open dependencies', async () => {
	const invoke = invocation(async () => {
		throw new Error('must not execute');
	});

	for (const timeoutMs of [0, -1, 1.5, NaN, 5001]) {
		expect(() => createHealthProbeRuntime({ invoke, timeoutMs })).toThrow('timeoutMs');
		expect(() => createHealthProbeBindings({ invoke, timeoutMs })).toThrow('timeoutMs');
	}

	for (const intervalMs of [0, 60_001]) {
		expect(() => createHealthProbeRuntime({ invoke, intervalMs })).toThrow('intervalMs');
	}

	const controller = new AbortController();

	controller.abort();
	const probes = createHealthProbeRuntime({ invoke, signal: controller.signal });

	expect((await probes.check()).ready).toBe(false);
	expect(await probes.schema()).toBe(false);
	expect(await probes.extra()).toEqual({});
	await probes.close();

	const immediatelyStopped = createHealthProbeRuntime({ invoke });

	const pendingCheck = immediatelyStopped.check();

	immediatelyStopped.stop();
	expect((await pendingCheck).ready).toBe(false);
	await immediatelyStopped.close();
});

test('owned close failures are preserved and borrowed clients remain borrowed', async () => {
	const failure = new Error('owned close failed');

	let closes = 0;

	const probes = createHealthProbeRuntime({
		invoke: invocation(async () => {}),
		redisUrl: 'redis://fixture.test',
		createRedisClient: () => ({
			async ping() {
				return 'PONG';
			},
			close() {
				closes++;
				throw failure;
			},
		}),
	});

	expect((await probes.check()).ready).toBe(true);
	const first = probes.close();

	expect(probes.close()).toBe(first);
	await expect(first).rejects.toBe(failure);
	expect(closes).toBe(1);

	const gate = deferred<unknown>();

	const borrowed = createHealthProbeRuntime({
		invoke: invocation(async () => {}),
		redisClient: {
			ping: () => gate.promise,
			close() {
				throw new Error('Borrowed close');
			},
		},
	});

	const checking = borrowed.check();

	await Promise.resolve();
	const closing = borrowed.close();

	expect((await checking).ready).toBe(false);
	await pending(closing);
	gate.resolve('PONG');
	await bounded(closing);
	expect(await checkRedis({ ping: async () => 'unexpected' })).toBe(false);
});

test('availability overrides cached readiness without rechecking dependencies', async () => {
	let available = true;

	let calls = 0;

	const probes = createHealthProbeRuntime({
		invoke: invocation(async () => {
			calls++;
		}),
		available: () => available,
	});

	try {
		expect((await probes.check()).ready).toBe(true);
		expect(await probes.schema()).toBe(true);
		expect(await probes.extra()).toEqual({});
		available = false;
		expect((await probes.check()).ready).toBe(false);
		expect(await probes.schema()).toBe(false);
		expect(await probes.extra()).toEqual({});
		expect(calls).toBe(1);
	} finally {
		await probes.close();
	}
});

test('a failed Redis acquisition leaves the next scheduled check able to open a client', async () => {
	let attempts = 0;

	const probes = createHealthProbeRuntime({
		invoke: invocation(async () => {}),
		redisUrl: 'redis://fixture.test',
		intervalMs: 5,
		createRedisClient: () => {
			if (++attempts === 1) {
				throw new Error('unavailable');
			}

			return { ping: async () => 'PONG', close: () => {} };
		},
	});

	try {
		expect((await probes.check()).ready).toBe(false);
		await Bun.sleep(15);
		expect((await probes.check()).ready).toBe(true);
		expect(attempts).toBe(2);
	} finally {
		await probes.close();
	}
});

test('one run of the schema check answers readiness and says why it is not ready', async () => {
	const failure = new Error('refused');

	const cases: [() => boolean | string, { ok: boolean; reason?: string; error?: unknown }][] = [
		[() => true, { ok: true }],
		[() => false, { ok: false, reason: 'The schema check reports not ready.' }],
		[() => 'Because.', { ok: false, reason: 'Because.' }],
		[
			() => {
				throw failure;
			},
			{ ok: false, error: failure },
		],
	];

	for (const [answer, report] of cases) {
		let runs = 0;

		const probes = createHealthProbeRuntime({
			invoke: invocation(async () => {}),
			schemaCheck: async () => {
				runs++;

				return answer();
			},
		});

		try {
			expect(await probes.schemaReport()).toEqual(report);
			expect(await probes.schema()).toBe(report.ok);
			expect(runs).toBe(1);
		} finally {
			await probes.close();
		}

		expect(await probes.schemaReport()).toEqual({
			ok: false,
			reason: 'The application is not available.',
		});
	}

	const unchecked = createHealthProbeRuntime({ invoke: invocation(async () => {}) });

	expect(await unchecked.schemaReport()).toEqual({ ok: true });
	await unchecked.close();
});
