import { expect, test } from 'bun:test';

import {
	createHealthProbeBindings,
	createHealthProbeRuntime,
	createHealthRoutes,
} from '#bootstrap/health';
import type { PersistenceInvocation } from '#core/contracts/persistence';

import { bounded, deferred, pending } from '../fixtures/applicationOwnershipSupport';
import { startScriptedRedis } from '../helpers/scriptedRedisServer';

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

/** A Redis peer whose answer to `PING` the test chooses; `undefined` answers nothing. */
function redisPeer(ping: () => string | undefined = () => '+PONG\r\n') {
	const server = startScriptedRedis(([command]) => (command === 'PING' ? ping() : '+OK\r\n'));

	return {
		...server,
		pings: () => server.commands.filter(([command]) => command === 'PING').length,
		/** The server sees a closed connection a moment after the client closed it. */
		closed: (count: number) =>
			bounded(
				(async () => {
					while (server.connections.closed < count) {
						await Bun.sleep(1);
					}
				})(),
				'closed Redis connection',
			),
	};
}

test('routes coalesce shared checks, reuse one Redis connection and cache bounded results', async () => {
	const entered = deferred(),
		release = deferred();

	let queries = 0,
		schemas = 0;

	const redis = redisPeer();

	const invoke = invocation(async () => {
		queries++;
		entered.resolve();
		await release.promise;
	});

	const options = {
		invoke,
		redisUrl: redis.url,
		timeoutMs: 5000,
		intervalMs: 60_000,
		schemaCheck: async () => {
			schemas++;
			await release.promise;

			return true;
		},
	};

	const probes = createHealthProbeRuntime(options);

	options.redisUrl = 'redis://changed.test';
	options.timeoutMs = 1;
	const routes = createHealthRoutes(probes, { debug: true });

	const responses = [...Array.from({ length: 20 }, () => routes['/ready']()), routes['/health']()];

	try {
		await bounded(entered.promise);
		expect(queries).toBe(1);
		release.resolve();
		const replies = await Promise.all(responses);

		expect(replies.every((response) => response.status === 200)).toBe(true);
		expect(await replies[0]?.json()).toEqual({
			status: 'ready',
			checks: { database: 'ok', redis: 'ok', schema: 'ok' },
		});
		expect(await replies.at(-1)?.text()).toBe('ok');
		expect(Object.keys(routes)).toEqual(['/live', '/health', '/ready']);
		expect((await routes['/ready']()).headers.get('cache-control')).toBe('no-store');
		expect([queries, redis.pings(), redis.connections.opened, schemas]).toEqual([1, 1, 1, 1]);
		const first = probes.close();

		expect(probes.close()).toBe(first);
		await first;
		await redis.closed(1);
		expect((await routes['/ready']()).status).toBe(503);
	} finally {
		release.resolve();
		await probes.close();
		redis.stop();
	}
});

test('a failed Redis check is retried on a new connection, and a healthy one is kept', async () => {
	let answer = '-ERR unavailable\r\n';

	const redis = redisPeer(() => answer);

	const probes = createHealthProbeRuntime({
		invoke: invocation(async () => {}),
		redisUrl: redis.url,
		intervalMs: 5,
	});

	try {
		expect(await probes.check()).toMatchObject({ ready: false, checks: { redis: 'error' } });
		await redis.closed(1);
		// A reply other than PONG is no answer either.
		answer = '+unexpected\r\n';
		await Bun.sleep(15);
		expect((await probes.check()).checks.redis).toBe('error');
		await redis.closed(2);
		answer = '+PONG\r\n';
		for (let run = 0; run < 2; run++) {
			await Bun.sleep(15);
			expect((await probes.check()).ready).toBe(true);
		}

		expect(redis.connections.opened).toBe(3);
	} finally {
		await probes.close();
		redis.stop();
	}
});

test('a Redis server that never answers holds neither a check nor the shutdown', async () => {
	const redis = redisPeer(() => undefined);

	const slow = createHealthProbeRuntime({
		invoke: invocation(async () => {}),
		redisUrl: redis.url,
		timeoutMs: 20,
	});

	const stopped = createHealthProbeRuntime({
		invoke: invocation(async () => {}),
		redisUrl: redis.url,
		timeoutMs: 5000,
	});

	try {
		expect((await bounded(slow.check())).checks.redis).toBe('error');
		await redis.closed(1);

		const checking = stopped.check();

		await bounded(
			(async () => {
				while (redis.pings() < 2) {
					await Bun.sleep(1);
				}
			})(),
		);
		await bounded(stopped.close());
		expect((await checking).ready).toBe(false);
		await redis.closed(2);
	} finally {
		await slow.close();
		await stopped.close();
		redis.stop();
	}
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

	const routes = createHealthRoutes(probes, { debug: false });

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

test('the schema check has a deadline and its failure stays private', async () => {
	const release = deferred();

	let schemaSignal: AbortSignal | undefined;

	const probes = createHealthProbeRuntime({
		invoke: invocation(async () => {}),
		timeoutMs: 20,
		schemaCheck: async (signal) => {
			schemaSignal = signal;
			await release.promise;

			throw new Error('private data');
		},
	});

	const routes = createHealthRoutes(probes, { debug: false });

	try {
		const health = routes['/health']();

		const ready = await bounded(routes['/ready']());

		expect(ready.status).toBe(503);
		expect(await ready.json()).toEqual({ status: 'not_ready' });
		expect(routes['/live']().status).toBe(200);
		const response = await bounded(health);

		expect(response.status).toBe(503);
		expect(await response.text()).toBe('degraded');
		expect(schemaSignal?.aborted).toBe(true);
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
	await probes.close();

	const immediatelyStopped = createHealthProbeRuntime({ invoke });

	const pendingCheck = immediatelyStopped.check();

	immediatelyStopped.stop();
	expect((await pendingCheck).ready).toBe(false);
	await immediatelyStopped.close();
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
		available = false;
		expect((await probes.check()).ready).toBe(false);
		expect(await probes.schema()).toBe(false);
		expect(calls).toBe(1);
	} finally {
		await probes.close();
	}
});

test('an address no Redis client accepts reports redis as an error', async () => {
	const probes = createHealthProbeRuntime({
		invoke: invocation(async () => {}),
		redisUrl: 'http://not-redis.test',
	});

	try {
		expect(await probes.check()).toMatchObject({ ready: false, checks: { redis: 'error' } });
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
