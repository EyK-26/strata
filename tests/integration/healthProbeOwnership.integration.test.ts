import { expect, test } from 'bun:test';

import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import {
	createHealthProbeBindings,
	createHealthRoutes,
	HEALTH_PROBES_TOKEN,
} from '@getstrata/bootstrap/health';
import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { createApplication } from '@getstrata/core/runtime/application';

import { bounded, deferred } from '../fixtures/applicationOwnershipSupport';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createMockDependencies } from '../unit/testHelpers';

test('health deadlines cancel native root acquisition while a max-one pool is occupied', () =>
	withIsolatedPostgres(async (database) => {
		const entered = deferred(),
			release = deferred();

		const app = createApplication({
			providers: [],
			services: [
				...createDatabaseBindings({
					default: 'main',
					connections: { main: { driver: 'pgsql', url: database.url, max: 1, poolTimeout: 10 } },
				}),
				...createHealthProbeBindings({
					invoke: (...args) => createPersistenceInvocation(app, 'main')(...args),
					timeoutMs: 25,
				}),
			],
		});

		let holding: Promise<void> | undefined;

		try {
			await app.start();
			const probes = await app.run((scope) => scope.resolve(HEALTH_PROBES_TOKEN));

			holding = app.run((scope) =>
				scope.resolve(DATABASE_SESSION_TOKEN).transaction(async (tx) => {
					await tx.execute({ text: 'SELECT 42', params: [] });
					entered.resolve();
					await release.promise;
				}),
			);
			await bounded(entered.promise, 'occupied native slot', 5000);
			expect((await bounded(probes.check(), 'bounded health response')).ready).toBe(false);
			// A timer-only response race would leave this actual invocation queued for ten seconds.
			await bounded(probes.drain(), 'cancelled actual acquisition');
			release.resolve();
			await bounded(holding);
			expect(
				await app.run((scope) =>
					scope.resolve(DATABASE_SESSION_TOKEN).execute({
						text: 'SELECT 7 AS value',
						params: [],
					}),
				),
			).toEqual([{ value: 7 }]);
		} finally {
			release.resolve();
			await holding;
			expect((await app.stop()).successful).toBe(true);
		}
	}, 'health_acquire'));

test('readiness turns unhealthy before native HTTP stop and closes the shared Redis owner once', () =>
	withIsolatedPostgres(async (database) => {
		let clients = 0,
			pings = 0,
			closes = 0,
			invocations = 0;

		let server: ReturnType<typeof Bun.serve> | undefined;

		let observedBeforeNativeStop = false;

		const app = createApplication({
			providers: [],
			services: [
				...createDatabaseBindings({
					default: 'main',
					connections: { main: { driver: 'pgsql', url: database.url, max: 1 } },
				}),
				...createHealthProbeBindings({
					invoke: (...args) => {
						invocations++;

						return createPersistenceInvocation(app, 'main')(...args);
					},
					redisUrl: 'redis://owned.test',
					timeoutMs: 5000,
					intervalMs: 60_000,
					createRedisClient: () => {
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
				}),
			],
			transports: [
				{
					name: 'health-native-http',
					async setup(scope) {
						const probes = scope.resolve(HEALTH_PROBES_TOKEN);

						const invoke = createPersistenceInvocation(app, 'main');

						const routes = createHealthRoutes(
							createMockDependencies(new ServiceContainer(), undefined, undefined, invoke),
							{ probes },
						);

						await scope.acquire({
							name: 'health-native-http.server',
							open: () => {
								server = Bun.serve({
									hostname: '127.0.0.1',
									port: 0,
									fetch: (request) => routes['/ready'](request),
								});

								return { ok: true, value: server };
							},
							async stop(owned) {
								const response = await bounded(fetch(owned.url));

								expect(response.status).toBe(503);
								expect(await response.json()).toMatchObject({ status: 'not_ready' });
								expect(closes).toBe(1);
								observedBeforeNativeStop = true;
								await owned.stop(false);
							},
							close: (owned) => owned.stop(true),
						});
					},
				},
			],
		});

		try {
			await app.start();

			if (!server) {
				throw new Error('HTTP fixture was not acquired');
			}

			const response = await bounded(fetch(server.url));

			expect(response.status).toBe(200);
			await response.text();
			expect([clients, pings, invocations]).toEqual([1, 1, 1]);
			const stopped = await bounded(app.stop(), 'health HTTP teardown', 5000);

			expect(stopped.successful).toBe(true);
			expect(observedBeforeNativeStop).toBe(true);
			expect([clients, pings, closes, invocations]).toEqual([1, 1, 1, 1]);
			expect(stopped.snapshot.retainedResources).toEqual([]);
		} finally {
			await app.stop();
		}
	}, 'health_stop'));
