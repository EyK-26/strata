import { spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';

import { resourceService } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import {
	createOwnedReadOnlyObservation,
	type ReadOnlyObservationExecutor,
} from '@getstrata/core/database/ownedReadOnlyObservation';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import {
	createFailedJobMetricsCollector,
	type FailedJobMetricsCollector,
} from '@getstrata/core/queue/failedJobMetrics';
import { createApplication } from '@getstrata/core/runtime/application';

import { bounded, deferred, pending } from '../fixtures/applicationOwnershipSupport';
import {
	createIsolatedPostgres,
	isolatedConnection,
	isolatedPostgresProvider,
	UNOPENED_POSTGRES,
} from '../helpers/isolatedPostgres';

/** PostgreSQL results are arrays with result metadata; compare only the rows. */
const rowsOf = <T>(rows: Promise<readonly T[]>): Promise<T[]> => rows.then((result) => [...result]);

/** A failed statement poisons the PostgreSQL transaction, so a refused write fails the observation. */
const WRITE_REFUSED = { code: 'DATABASE_TRANSACTION_ROLLBACK_ONLY' };

const readOnlyState = (database: ReadOnlyObservationExecutor) =>
	rowsOf(
		database.execute<{ state: string }>({
			text: "SELECT current_setting('transaction_read_only') AS state",
			params: [],
		}),
	);

function present<T>(value: T | undefined): T {
	assert.ok(value !== undefined);

	return value;
}

const observe = <T>(promise: Promise<T>) =>
	promise.then(
		(value) => ({ ok: true as const, value }),
		(error) => ({ ok: false as const, error }),
	);

test('read-only observation rejects an empty connection name during assembly', () => {
	const app = createApplication({ providers: [] });

	assert.throws(
		() => createOwnedReadOnlyObservation(app, ' ', UNOPENED_POSTGRES),
		/needs a connection name/,
	);
});

test('BP8 read-only collector times out its waiter while actual callback keeps application cleanup joined', async () => {
	const isolated = await createIsolatedPostgres('b3_observe');

	const options = isolatedConnection(isolated);

	const closed: string[] = [];

	const Sentinel = createServiceToken<object>('observation.close.sentinel');

	const app = createApplication({
		providers: [isolatedPostgresProvider(isolated)],
		services: [
			...createDatabaseBindings({
				default: 'main',
				connections: { main: options },
			}),
			resourceService(Sentinel, {
				lifetime: 'application',
				dependencies: [],
				create: () => ({
					name: 'observation.close.sentinel',
					open: () => ({ ok: true, value: {} }),
					close: () => {
						closed.push('close');
					},
				}),
			}),
		],
	});

	const entered = deferred();

	const release = deferred();

	let stop: ReturnType<typeof app.stop> | undefined;

	let collected: ReturnType<typeof observe> | undefined;

	let collector: FailedJobMetricsCollector | undefined;

	let closing: Promise<void> | undefined;

	await app.start();
	try {
		await app.run(async (scope) => {
			const db = scope.resolve(DATABASE_SESSION_TOKEN);

			await db.execute({ text: 'CREATE TABLE failed_job (id INTEGER PRIMARY KEY)', params: [] });
			await db.execute({ text: 'INSERT INTO failed_job VALUES (37)', params: [] });
		});
		const collect = createOwnedReadOnlyObservation(app, 'main', options);

		collector = createFailedJobMetricsCollector({
			timeoutMs: 1500,
			observeReadOnly: (timeout, work) =>
				collect(timeout, async (database, remaining) => {
					assert.deepEqual(
						await rowsOf(database.execute({ text: 'SELECT id FROM failed_job', params: [] })),
						[{ id: 37 }],
					);
					assert.deepEqual(await readOnlyState(database), [{ state: 'on' }]);
					const snapshot = await work(database, remaining);

					entered.resolve();
					await release.promise;
					// The refused write is last: it fails this observation, not an earlier read.
					await assert.rejects(
						database.execute({ text: 'INSERT INTO failed_job VALUES (99)', params: [] }),
					);

					return snapshot;
				}),
		});
		collected = observe(collector.collect());
		await bounded(
			Promise.race([
				entered.promise,
				collected.then((outcome) => {
					if (!outcome.ok) {
						throw outcome.error;
					}

					throw new Error('Collector settled before callback entry');
				}),
			]),
			'real read-only callback entry',
			3000,
		);
		const timedOut = await bounded(collected, 'collector timeout waiter', 3000);

		assert.equal(
			timedOut.ok,
			false,
			'Timeout ends the collector waiter without adopting its held callback',
		);
		closing = collector.close();
		await pending(closing);
		stop = app.stop();
		await pending(stop);
		assert.deepEqual(closed, [], 'Actual callback ownership prevents app resource/pool close');
		release.resolve();
		await bounded(stop, 'actual callback join and app stop');
		assert.deepEqual(closed, ['close']);
	} finally {
		release.resolve();
		await Promise.allSettled([collected, closing, stop]);
		await collector?.close();
		await app.stop();
	}
});

test('owned read-only observations reject only the same live application connection transaction', async () => {
	const databases = await Promise.all([
		createIsolatedPostgres('b3_observe'),
		createIsolatedPostgres('b3_observe'),
	]);

	const main = isolatedConnection(present(databases[0]));

	const other = isolatedConnection(present(databases[1]));

	// Reusing declarations must still give each original application its own owner identity.
	const services = createDatabaseBindings({ default: 'main', connections: { main, other } });

	const app = createApplication({ providers: [], services });

	const foreign = createApplication({ providers: [], services });

	const own = createOwnedReadOnlyObservation(app, 'main', main);

	const otherPool = createOwnedReadOnlyObservation(app, 'other', other);

	const foreignApp = createOwnedReadOnlyObservation(foreign, 'main', main);

	const gate = deferred();

	let stale: Promise<unknown> | undefined;

	let deniedCallbackAdmissions = 0;

	const read = (observation: typeof own) =>
		observation(1000, async (database) => {
			assert.deepEqual(await rowsOf(database.execute({ text: 'SELECT 71 AS value', params: [] })), [
				{ value: 71 },
			]);
			assert.deepEqual(await readOnlyState(database), [{ state: 'on' }]);

			return 'observed';
		});

	const refuseWrite = (observation: typeof own) =>
		observation(1000, async (database) => {
			await assert.rejects(
				database.execute({ text: 'CREATE TABLE forbidden (id INTEGER)', params: [] }),
			);
		});

	await app.start();
	await foreign.start();
	try {
		await app.run(async (scope) => {
			const database = scope.resolve(DATABASE_SESSION_TOKEN);

			await database.transaction(async (selected) => {
				await selected.execute({ text: 'SELECT 1', params: [] });
				await assert.rejects(
					own(1000, async () => {
						deniedCallbackAdmissions++;
					}),
					/independent transaction/,
				);
				assert.equal(deniedCallbackAdmissions, 0);
				await selected.transaction(async (nested) => {
					await assert.rejects(
						own(1000, async () => {
							deniedCallbackAdmissions++;
						}),
						/independent transaction/,
					);
					assert.equal(deniedCallbackAdmissions, 0);
					assert.equal(await read(otherPool), 'observed');
					assert.equal(await read(foreignApp), 'observed');
					await nested.execute({ text: 'SELECT 1', params: [] });
				});
				// A different app's nested transaction cannot conceal the live parent owner.
				await foreign.run(async (otherScope) => {
					await otherScope
						.resolve(DATABASE_SESSION_TOKEN)
						.connection('other')
						.transaction(async () => {
							await assert.rejects(
								own(1000, async () => {
									deniedCallbackAdmissions++;
								}),
								/independent transaction/,
							);
							assert.equal(deniedCallbackAdmissions, 0);
						});
				});
				assert.equal(
					await read(otherPool),
					'observed',
					'A different configured pool remains independent',
				);
				assert.equal(
					await read(foreignApp),
					'observed',
					'A reused declaration in another app has independent ownership',
				);
				await selected.execute({ text: 'SELECT 1', params: [] });
				// This callback retains the original ALS lineage, but its transaction ends before admission.
				stale = gate.promise.then(() => read(own));
			});
		});
		gate.resolve();
		assert.equal(
			await stale,
			'observed',
			'A terminal transaction lineage cannot deny new observations',
		);
		await assert.rejects(refuseWrite(own), WRITE_REFUSED);
		assert.equal(await read(own), 'observed', 'A refused write leaves no residue');
		const invalid = createOwnedReadOnlyObservation(app, 'missing', main);

		await assert.rejects(read(invalid), /Unknown read-only observation connection/);
	} finally {
		gate.resolve();
		await Promise.allSettled([stale]);
		const stopped = await Promise.all([app.stop(), foreign.stop()]);

		await Promise.all(databases.map((database) => database.drop()));
		assert.ok(stopped.every((result) => result.successful));
	}
});

test('read-only observation validates public admission and expires its real isolated executor', async () => {
	const isolated = await createIsolatedPostgres('b3_observe');

	const options = isolatedConnection(isolated);

	let effects = 0;

	let callbacks = 0;

	let captured: ReadOnlyObservationExecutor | undefined;

	const app = createApplication({
		providers: [
			isolatedPostgresProvider(isolated),
			{
				name: 'observation.admission',
				setup() {
					effects++;
				},
			},
		],
		services: createDatabaseBindings({ default: 'main', connections: { main: options } }),
	});

	const read = createOwnedReadOnlyObservation(app, 'main', options);

	const work = async () => {
		callbacks++;
	};

	try {
		assert.throws(
			() =>
				createOwnedReadOnlyObservation(app, 'main', options, { postgresPolicy: 'tenant' } as never),
			/Unsupported PostgreSQL observation policy/,
		);
		for (const timeout of [0, -1, 1.5, 5001, Infinity, NaN]) {
			assert.throws(() => read(timeout, work), /SQL observation timeout/);
		}

		assert.throws(() => read(1000, null as never), /requires a callback/);
		assert.equal(effects, 0);
		assert.equal(callbacks, 0);
		await app.start();
		await app.run(async (scope) => {
			const db = scope.resolve(DATABASE_SESSION_TOKEN);

			await db.execute({ text: 'CREATE TABLE observation_admission (value INTEGER)', params: [] });
			await db.execute({ text: 'INSERT INTO observation_admission VALUES (67)', params: [] });
		});
		// SQLite-only: a foreign-driver declaration; delete with the SQLite driver.
		const mismatch = createOwnedReadOnlyObservation(app, 'main', {
			driver: 'sqlite',
			filename: ':memory:',
		});

		await assert.rejects(mismatch(1000, work), /driver differs from the selected connection/);
		assert.equal(
			callbacks,
			0,
			'Driver mismatch rejects before callback or foreign-driver acquisition',
		);
		// Both declarations and observer captured this original config, not its later mutations.
		Reflect.set(options, 'driver', 'unsupported');
		options.url = 'postgres://unused.invalid/no-connection-allowed';
		await read(1000, async (database) => {
			callbacks++;
			captured = database;
			assert.equal(database.dialect.driver, 'pgsql');
			assert.deepEqual(
				await rowsOf(
					database.execute({ text: 'SELECT value FROM observation_admission', params: [] }),
				),
				[{ value: 67 }],
			);
			assert.deepEqual(await readOnlyState(database), [{ state: 'on' }]);
		});
		assert.equal(callbacks, 1);
		await assert.rejects(
			read(1000, async (database) => {
				await assert.rejects(
					database.execute({ text: 'INSERT INTO observation_admission VALUES (99)', params: [] }),
				);
			}),
			WRITE_REFUSED,
		);
		assert.ok(captured);
		await read(1000, async (_database, remaining) => {
			const elapsed = spyOn(performance, 'now').mockReturnValue(Number.MAX_SAFE_INTEGER);

			try {
				assert.throws(remaining, /SQL observation timed out/);
			} finally {
				elapsed.mockRestore();
			}
		});

		let getterEffects = 0;

		const expiredStatement = Object.defineProperty({}, 'text', {
			enumerable: true,
			get() {
				getterEffects++;

				return 'INSERT INTO observation_admission VALUES (101)';
			},
		});

		let rejected: Promise<readonly unknown[]> | undefined;

		assert.doesNotThrow(() => {
			rejected = captured?.execute(expiredStatement as never);
		});
		assert.ok(rejected instanceof Promise);
		await assert.rejects(
			rejected,
			(error: unknown) =>
				error instanceof Error && Reflect.get(error, 'code') === 'APPLICATION_SCOPE_EXPIRED',
		);
		assert.equal(
			getterEffects,
			0,
			'Expired ownership denies before reading the supplied statement',
		);
		await app.run(async (scope) => {
			assert.deepEqual(
				await rowsOf(
					scope
						.resolve(DATABASE_SESSION_TOKEN)
						.execute({ text: 'SELECT value FROM observation_admission', params: [] }),
				),
				[{ value: 67 }],
			);
		});
	} finally {
		const stopped = await app.stop();

		assert.equal(stopped.successful, true);
		assert.deepEqual(stopped.snapshot.retainedResources, []);
	}
});
