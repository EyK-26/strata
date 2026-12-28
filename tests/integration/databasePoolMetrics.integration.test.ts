import { expect, test } from 'bun:test';

import { createMetricsRoutes } from '#bootstrap/metricsRoutes';
import { createServiceToken } from '#core/contracts/token';
import { createDatabaseBindings } from '#core/database/bindings';
import type { DatabaseSession } from '#core/database/session';
import { DATABASE_POOL_METRICS_TOKEN, DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { createApplication } from '#core/runtime/application';

import { createBunSqlPool } from '../../src/core/database/postgresNative';
import { bounded, deferred } from '../fixtures/applicationOwnershipSupport';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

test('native max-one saturation is visible without scrape checkout and stays application-owned', () =>
	withIsolatedPostgres(async (database) => {
		const operations = createServiceToken<DatabaseSession>('pool.operations');

		const build = () =>
			createApplication({
				providers: [],
				services: createDatabaseBindings({
					main: { url: database.url, max: 1, poolTimeout: 2 },
					operations: {
						connection: { url: database.url, max: 1, poolTimeout: 2 },
						token: operations,
					},
				}),
			});

		const app = build(),
			other = build();

		const entered = deferred(),
			release = deferred();

		let holding: Promise<unknown> | undefined;

		let queued: Promise<unknown> | undefined;

		try {
			await app.start();
			await other.start();
			const metrics = await app.run((scope) => scope.resolve(DATABASE_POOL_METRICS_TOKEN));

			const otherMetrics = await other.run((scope) => scope.resolve(DATABASE_POOL_METRICS_TOKEN));

			holding = app.run((scope) =>
				scope.resolve(DATABASE_SESSION_TOKEN).transaction(async (tx) => {
					await tx.execute({ text: 'SELECT 1', params: [] });
					entered.resolve();
					await release.promise;
				}),
			);
			await bounded(entered.promise);
			queued = app.run((scope) =>
				scope.resolve(DATABASE_SESSION_TOKEN).execute({
					text: 'SELECT 7 AS value',
					params: [],
				}),
			);
			await bounded(
				(async () => {
					const deadline = performance.now() + 1000;

					while (performance.now() < deadline) {
						if (metrics.snapshot().find((pool) => pool.connection === 'main')?.waiting === 1) {
							return;
						}

						await Bun.sleep(1);
					}

					throw new Error('Native checkout did not enter the pool wait');
				})(),
			);

			expect(metrics.snapshot().find((pool) => pool.connection === 'main')).toMatchObject({
				inflight: 1,
				waiting: 1,
			});
			expect(
				otherMetrics
					.snapshot()
					.every((pool) => pool.inflight === 0 && pool.waiting === 0 && pool.nativeUnsettled === 0),
			).toBe(true);
			expect(
				await app.run((scope) =>
					scope.resolve(operations).execute({
						text: 'SELECT 8 AS value',
						params: [],
					}),
				),
			).toEqual([{ value: 8 }]);

			const route = createMetricsRoutes({
				authorization: { token: 'pool-fixture', production: true },
				databasePools: metrics,
			}).routes['/metrics'];

			const response = await bounded(
				route(
					new Request('http://localhost/metrics', {
						headers: { authorization: 'Bearer pool-fixture' },
					}),
				),
			);

			const text = await response.text();

			expect(text).toContain('strata_database_pool_collector_success 1');
			expect(text).toContain('strata_database_pool_inflight{connection="main"} 1');
			expect(text).toContain('strata_database_pool_waiting{connection="main"} 1');
			expect(text).toContain('strata_database_pool_waiting{connection="operations"} 0');
			expect(text).not.toContain(database.url);
			expect(metrics.snapshot().find((pool) => pool.connection === 'main')?.waiting).toBe(1);

			release.resolve();
			await bounded(holding);
			expect(await bounded(queued)).toEqual([{ value: 7 }]);
			const settled = metrics.snapshot().find((pool) => pool.connection === 'main');

			const acquired = settled?.acquisitions.find((item) => item.outcome === 'acquired');

			expect(settled).toMatchObject({ inflight: 0, waiting: 0, nativeUnsettled: 0 });
			expect(acquired?.count).toBe(2);
			expect(acquired?.sumSeconds).toBeGreaterThan(0);
		} finally {
			release.resolve();
			await bounded(Promise.allSettled([holding, queued]));
			expect((await app.stop()).successful).toBe(true);
			expect((await other.stop()).successful).toBe(true);
		}
	}, 'pool_metrics'));

test('native URL prepare=false disables named prepared statements on the reserved session', () =>
	withIsolatedPostgres(async (database) => {
		for (const prepare of ['true', 'false']) {
			const url = new URL(database.url);

			url.searchParams.set('prepare', prepare);
			const pool = createBunSqlPool({ url: url.href, max: 1 });

			const connection = await pool.reserve();

			try {
				for (let index = 0; index < 3; index++) {
					expect([...(await connection.unsafe('SELECT $1::integer AS value', [index]))]).toEqual([
						{ value: index },
					]);
				}

				const rows = await connection.unsafe(
					'SELECT count(*)::integer AS count FROM pg_prepared_statements',
				);

				const count = Number(rows[0]?.count);

				if (prepare === 'false') {
					expect(count).toBe(0);
				} else {
					expect(count).toBeGreaterThan(0);
				}
			} finally {
				await connection.release();
				await pool.close();
			}
		}
	}, 'pool_prepare'));
