import { expect, test } from 'bun:test';

import {
	createHealthProbeBindings,
	createHealthRoutes,
	HEALTH_PROBES_TOKEN,
} from '#bootstrap/health';
import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { createDatabaseBindings } from '#core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { createApplication } from '#core/runtime/application';

import { bounded, deferred } from '../fixtures/applicationOwnershipSupport';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { startScriptedRedis } from '../helpers/scriptedRedisServer';

test('health deadlines cancel native root acquisition while a max-one pool is occupied', () =>
	withIsolatedPostgres(async (database) => {
		const entered = deferred(),
			release = deferred();

		const app = createApplication({
			providers: [],
			services: [
				...createDatabaseBindings({
					main: { url: database.url, max: 1, poolTimeout: 10 },
				}),
				...createHealthProbeBindings({
					invoke: (...args) => createPersistenceInvocation(app)(...args),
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
		let invocations = 0;

		const redis = startScriptedRedis(([command]) => (command === 'PING' ? '+PONG\r\n' : '+OK\r\n'));

		const pings = () => redis.commands.filter(([command]) => command === 'PING').length;

		/** A closed connection is seen by the server a moment after the client closed it. */
		const closed = () =>
			bounded(
				(async () => {
					while (redis.connections.closed < 1) {
						await Bun.sleep(1);
					}
				})(),
				'closed Redis connection',
			);

		let server: ReturnType<typeof Bun.serve> | undefined;

		let observedBeforeNativeStop = false;

		const app = createApplication({
			providers: [],
			services: [
				...createDatabaseBindings({
					main: { url: database.url, max: 1 },
				}),
				...createHealthProbeBindings({
					invoke: (...args) => {
						invocations++;

						return createPersistenceInvocation(app)(...args);
					},
					redisUrl: redis.url,
					timeoutMs: 5000,
					intervalMs: 60_000,
				}),
			],
			transports: [
				{
					name: 'health-native-http',
					async setup(scope) {
						const probes = scope.resolve(HEALTH_PROBES_TOKEN);

						const routes = createHealthRoutes(probes, { debug: false });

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
								await closed();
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
			expect([redis.connections.opened, pings(), invocations]).toEqual([1, 1, 1]);
			const stopped = await bounded(app.stop(), 'health HTTP teardown', 5000);

			expect(stopped.successful).toBe(true);
			expect(observedBeforeNativeStop).toBe(true);
			expect([redis.connections.opened, pings(), redis.connections.closed, invocations]).toEqual([
				1, 1, 1, 1,
			]);
			expect(stopped.snapshot.retainedResources).toEqual([]);
		} finally {
			await app.stop();
			redis.stop();
		}
	}, 'health_stop'));
