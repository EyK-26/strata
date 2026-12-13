import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { createMetricsRoutes, createMetricsRuntime } from '@getstrata/bootstrap/metricsRoutes';
import { resourceService } from '@getstrata/core/contracts/services';
import type { ServiceToken } from '@getstrata/core/contracts/token';
import { renderDatabasePoolMetrics } from '@getstrata/core/database/acquisitionMetrics';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import type { RawPool } from '@getstrata/core/database/driverPorts';
import { DATABASE_POOL_METRICS_TOKEN } from '@getstrata/core/database/tokens';
import { createApplication } from '@getstrata/core/runtime/application';

import {
	createRawPostgresPoolFromNative,
	type PostgresNativePool,
	type PostgresNativeReserved,
} from '../../src/core/database/rawPostgres';
import { bounded, deferred, pending } from '../fixtures/applicationOwnershipSupport';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

function native(reserve: PostgresNativePool['reserve']): PostgresNativePool {
	return {
		reserve,
		async unsafe() {
			throw new Error('Framework queries must reserve first');
		},
		async close() {},
	};
}

test('pool observations follow waiting, SQL and release acknowledgement without scrape SQL', async () => {
	const arrived = deferred<PostgresNativeReserved>();

	const reserving = deferred(),
		executing = deferred(),
		finish = deferred();

	const releasing = deferred(),
		release = deferred();

	let reserves = 0;

	let statements = 0;

	const pool = createRawPostgresPoolFromNative(
		native(async () => {
			reserves++;
			reserving.resolve();

			return arrived.promise;
		}),
	);

	const metrics = pool.metrics;

	assert.ok(metrics);

	const running = pool.execute({ text: 'SELECT 1', params: [] });

	try {
		await bounded(reserving.promise);
		expect(metrics.snapshot()).toMatchObject({ inflight: 0, waiting: 1, nativeUnsettled: 1 });
		arrived.resolve({
			async unsafe() {
				statements++;
				executing.resolve();
				await finish.promise;

				return [];
			},
			async release() {
				releasing.resolve();
				await release.promise;
			},
			async close() {},
		});
		await bounded(executing.promise);
		expect(metrics.snapshot()).toMatchObject({ inflight: 1, waiting: 0, nativeUnsettled: 0 });
		const snapshot = metrics.snapshot();

		Reflect.set(snapshot, 'waiting', 99);
		assert.ok(snapshot.acquisitions[0]);
		Reflect.set(snapshot.acquisitions[0].buckets, '0', 99);
		expect(metrics.snapshot().waiting).toBe(0);
		expect(metrics.snapshot().acquisitions[0]?.buckets[0]).toBeLessThanOrEqual(1);
		const observed = { snapshot: () => [{ connection: 'main"\\\n', ...metrics.snapshot() }] };

		const runtime = createMetricsRuntime({ databasePools: observed });

		const routes = createMetricsRoutes({
			...runtime.options,
			authorization: { production: false },
		});

		const text = await (await routes['/metrics'](new Request('http://localhost/metrics'))).text();

		expect(text).toContain('strata_database_pool_inflight{connection="main\\"\\\\\\n"} 1');
		expect(text).toContain('outcome="acquired",le="+Inf"} 1');
		expect(reserves).toBe(1);
		expect(statements).toBe(1);
		await runtime.close();
		expect(metrics.snapshot().inflight).toBe(1);
		finish.resolve();
		await bounded(releasing.promise);
		await pending(running);
		expect(metrics.snapshot().inflight).toBe(1);
		release.resolve();
		await bounded(running);
		expect(metrics.snapshot()).toMatchObject({ inflight: 0, waiting: 0, nativeUnsettled: 0 });
	} finally {
		finish.resolve();
		release.resolve();
		arrived.resolve({
			async unsafe() {
				return [];
			},
			release() {},
			close() {},
		});
		await running;
		await pool.close();
	}
});

for (const outcome of ['aborted', 'timed_out', 'closed', 'failed'] as const) {
	test(`pool metrics retain unsettled native ownership after ${outcome}`, async () => {
		const actual = deferred<PostgresNativeReserved>();

		const reserving = deferred(),
			disposing = deferred(),
			dispose = deferred();

		const controller = new AbortController();

		const failure = new Error('opaque native or caller failure');

		const pool = createRawPostgresPoolFromNative(
			native(async () => {
				reserving.resolve();

				return actual.promise;
			}),
			{ poolTimeout: outcome === 'timed_out' ? 0.01 : 10 },
		);

		const metrics = pool.metrics;

		assert.ok(metrics);

		const waiting = pool.checkout({ signal: controller.signal });

		let closing: void | Promise<void> = Promise.resolve();

		try {
			await bounded(reserving.promise);

			if (outcome === 'aborted') {
				controller.abort(failure);
			} else if (outcome === 'closed') {
				closing = pool.close();
			} else if (outcome === 'failed') {
				actual.reject(failure);
			}

			expect((await bounded(waiting)).ok).toBe(false);
			expect(metrics.snapshot().waiting).toBe(0);
			expect(metrics.snapshot().nativeUnsettled).toBe(outcome === 'failed' ? 0 : 1);
			expect(metrics.snapshot().acquisitions.find((item) => item.outcome === outcome)?.count).toBe(
				1,
			);

			if (outcome !== 'failed') {
				const acknowledge = async () => {
					disposing.resolve();
					await dispose.promise;
				};

				actual.resolve({
					async unsafe() {
						throw new Error('Abandoned SQL must not execute');
					},
					release: acknowledge,
					close: acknowledge,
				});
				await bounded(disposing.promise);
				expect(metrics.snapshot()).toMatchObject({ inflight: 1, waiting: 0, nativeUnsettled: 0 });
				dispose.resolve();
			}

			await pool.close();
			await closing;
			expect(metrics.snapshot()).toMatchObject({ inflight: 0, waiting: 0, nativeUnsettled: 0 });
		} finally {
			dispose.resolve();
			actual.resolve({
				async unsafe() {
					return [];
				},
				release() {},
				close() {},
			});
			await pool.close();
		}
	});
}

test('an unacknowledged release remains visible rather than reporting a free slot', async () => {
	const failure = new Error('release acknowledgement missing');

	const pool = createRawPostgresPoolFromNative(
		native(async () => ({
			async unsafe() {
				return [];
			},
			async release() {
				throw failure;
			},
			async close() {},
		})),
	);

	try {
		await expect(pool.execute({ text: 'SELECT 1', params: [] })).rejects.toBe(failure);
		expect(pool.metrics?.snapshot()).toMatchObject({ inflight: 1, waiting: 0, nativeUnsettled: 0 });
	} finally {
		await pool.close();
	}
});

test('renderer rejects malformed observations and unavailable scrapes omit gauges', async () => {
	const pool = createRawPostgresPoolFromNative(
		native(async () => {
			throw new Error('Scraping must not reserve');
		}),
	);

	assert.ok(pool.metrics);
	const sample = { connection: 'main', ...pool.metrics.snapshot() };

	const invalid: unknown[] = [
		{ ...sample, connection: '' },
		{ ...sample, connection: 1 },
		{ ...sample, inflight: -1 },
		{ ...sample, waiting: 0.5 },
		{ ...sample, nativeUnsettled: NaN },
		{ ...sample, acquisitions: [] },
		{ ...sample, acquisitions: Array(5) },
	];

	for (const change of [
		{ outcome: 'unknown' },
		{ count: -1 },
		{ sumSeconds: NaN },
		{ buckets: [] },
		{ buckets: Array(12) },
		{ buckets: [1, ...Array(11).fill(0)], count: 2 },
		{ buckets: Array(12).fill(1), count: 0 },
		{ buckets: Array(12).fill(0.5), count: 1 },
	]) {
		invalid.push({
			...sample,
			acquisitions: [{ ...sample.acquisitions[0], ...change }, ...sample.acquisitions.slice(1)],
		});
	}

	try {
		expect(() => renderDatabasePoolMetrics([sample, sample])).toThrow(
			'Invalid database pool metrics',
		);
		for (const snapshot of invalid) {
			expect(() => renderDatabasePoolMetrics([snapshot] as never)).toThrow(
				'Invalid database pool metrics',
			);
		}

		const routes = createMetricsRoutes({
			authorization: { production: false },
			databasePools: {
				snapshot() {
					throw new Error('Unavailable observation');
				},
			},
		});

		const text = await (await routes['/metrics'](new Request('http://localhost/metrics'))).text();

		expect(text).toContain('strata_database_pool_collector_success 0');
		expect(text).not.toContain('strata_database_pool_inflight{');
	} finally {
		await pool.close();
	}
});

test('custom pools without observations report unavailable instead of synthetic zeroes', async () => {
	const pool = createRawPostgresPoolFromNative(
		native(async () => {
			throw new Error('Observation must not acquire SQL');
		}),
	);

	const { metrics: _metrics, ...custom } = pool;

	const declarations = createDatabaseBindings({
		default: 'main',
		connections: { main: UNOPENED_POSTGRES },
	});

	const resource = declarations.find((item) => item.kind === 'resource');

	if (resource?.kind !== 'resource') {
		throw new Error('Missing pool resource');
	}

	const app = createApplication({
		providers: [],
		services: declarations,
		overrides: [
			resourceService(resource.token as ServiceToken<RawPool>, {
				lifetime: 'application',
				dependencies: resource.dependencies,
				create: () => ({
					name: 'custom-unobserved-pool',
					open: () => ({ ok: true, value: custom }),
					close: (owned) => owned.close(),
				}),
			}),
		],
	});

	try {
		await app.start();
		const observed = await app.run((scope) => scope.resolve(DATABASE_POOL_METRICS_TOKEN));

		expect(() => observed.snapshot()).toThrow('does not expose metrics');
	} finally {
		expect((await app.stop()).successful).toBe(true);
	}
});
