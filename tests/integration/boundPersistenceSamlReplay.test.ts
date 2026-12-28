import { test } from 'bun:test';
import assert from 'node:assert/strict';

import { SQL } from 'bun';

import {
	createSqlSamlAssertionReplayStore,
	type SamlAssertionReplayStore,
} from '#core/auth/saml/samlServiceProvider';
import { createDatabaseBindings } from '#core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { createApplication } from '#core/runtime/application';

import {
	createIsolatedPostgres,
	createIsolatedPostgresDatabases,
	isolatedConnection,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
} from '../helpers/isolatedPostgres';

/** PostgreSQL results are arrays with result metadata; compare only the rows. */
const rowsOf = <T>(rows: Promise<readonly T[]>): Promise<T[]> => rows.then((result) => [...result]);

const REPLAY_TABLE =
	'CREATE TABLE auth_saml_assertions (assertion_id TEXT PRIMARY KEY, consumed_at TIMESTAMPTZ)';

test('BP7 explicit SQL SAML replay stores isolate the same assertion between apps and reject expired authority', async () => {
	const databases = await createIsolatedPostgresDatabases(['b3_saml', 'b3_saml']);

	const apps = databases.map((database) =>
		createApplication({
			providers: [isolatedPostgresProvider(database)],
			services: createDatabaseBindings({
				main: isolatedConnection(database),
			}),
		}),
	);

	const stores: SamlAssertionReplayStore[] = [];

	try {
		await Promise.all(
			apps.map((app, index) =>
				startIsolatedPostgresApplication(app, databases.slice(index, index + 1)),
			),
		);
		await Promise.all(
			apps.map((app, index) =>
				app.run(async (scope) => {
					const db = scope.resolve(DATABASE_SESSION_TOKEN);

					await db.execute({
						text: REPLAY_TABLE,
						params: [],
					});
					const store = createSqlSamlAssertionReplayStore(db);

					stores[index] = store;
					await store.consume('same-signed-assertion');
					await assert.rejects(store.consume('same-signed-assertion'), /replay/);
					await assert.rejects(
						db.transaction(async (tx) => {
							await createSqlSamlAssertionReplayStore(tx).consume('rolled-back');
							throw new Error('outer rollback');
						}),
						/outer rollback/,
					);
					await db.transaction(async (tx) => {
						await assert.rejects(
							tx.transaction(async (child) => {
								await createSqlSamlAssertionReplayStore(child).consume('savepoint-rollback');
								throw new Error('child rollback');
							}),
							/child rollback/,
						);
						const nested = createSqlSamlAssertionReplayStore(tx);

						await nested.consume(`child-${index}`);
					});
					assert.deepEqual(
						await rowsOf(
							db.execute({
								text: 'SELECT assertion_id FROM auth_saml_assertions ORDER BY assertion_id',
								params: [],
							}),
						),
						[{ assertion_id: `child-${index}` }, { assertion_id: 'same-signed-assertion' }],
					);
				}),
			),
		);
		for (const store of stores) {
			await assert.rejects(store.consume('expired-invocation'));
		}

		await Promise.all(
			apps.map((app) =>
				app.run(async (scope) => {
					assert.deepEqual(
						await rowsOf(
							scope.resolve(DATABASE_SESSION_TOKEN).execute({
								text: "SELECT assertion_id FROM auth_saml_assertions WHERE assertion_id = 'expired-invocation'",
								params: [],
							}),
						),
						[],
					);
				}),
			),
		);
	} finally {
		for (const app of apps) {
			assert.equal((await app.stop()).successful, true);
		}
	}
});

test('selected SQL replay retention is atomic with consume, including a failing cleanup', async () => {
	const database = await createIsolatedPostgres('b3_saml');

	const app = createApplication({
		providers: [isolatedPostgresProvider(database)],
		services: createDatabaseBindings({
			main: isolatedConnection(database),
		}),
	});

	try {
		await startIsolatedPostgresApplication(app, [database]);
		await app.run(async (scope) => {
			const db = scope.resolve(DATABASE_SESSION_TOKEN);

			await db.execute({ text: REPLAY_TABLE, params: [] });
			await db.execute({
				text: 'INSERT INTO auth_saml_assertions VALUES ($1,$2)',
				params: ['expired', new Date(Date.now() - 7200000).toISOString()],
			});
			await createSqlSamlAssertionReplayStore(db).consume('fresh');
			assert.deepEqual(
				await rowsOf(
					db.execute({ text: 'SELECT assertion_id FROM auth_saml_assertions', params: [] }),
				),
				[{ assertion_id: 'fresh' }],
			);
			await db.execute({
				text: 'INSERT INTO auth_saml_assertions VALUES ($1,$2)',
				params: ['expired-again', new Date(Date.now() - 7200000).toISOString()],
			});
			await db.execute({
				text: "CREATE FUNCTION fail_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'cleanup failure'; END $$",
				params: [],
			});
			await db.execute({
				text: 'CREATE TRIGGER fail_cleanup BEFORE DELETE ON auth_saml_assertions FOR EACH ROW EXECUTE FUNCTION fail_cleanup()',
				params: [],
			});
			await assert.rejects(createSqlSamlAssertionReplayStore(db).consume('must-roll-back'));
			assert.deepEqual(
				await rowsOf(
					db.execute({
						text: 'SELECT assertion_id FROM auth_saml_assertions ORDER BY assertion_id',
						params: [],
					}),
				),
				[{ assertion_id: 'expired-again' }, { assertion_id: 'fresh' }],
			);
		});
	} finally {
		assert.equal((await app.stop()).successful, true);
	}
});

test('one of two applications that consume an assertion at once on one database is refused', async () => {
	const database = await createIsolatedPostgres('b3_saml');

	// The first application owns the database, the second only connects to it.
	const apps = [[isolatedPostgresProvider(database)], []].map((providers) =>
		createApplication({
			providers,
			services: createDatabaseBindings({ main: isolatedConnection(database) }),
		}),
	);

	const [first, second] = apps;

	assert.ok(first && second);

	try {
		await startIsolatedPostgresApplication(first, [database]);
		await second.start();
		await first.run((scope) =>
			scope.resolve(DATABASE_SESSION_TOKEN).execute({ text: REPLAY_TABLE, params: [] }),
		);
		const consumed = Promise.withResolvers<void>();

		const commit = Promise.withResolvers<void>();

		const winner = first.run((scope) =>
			scope.resolve(DATABASE_SESSION_TOKEN).transaction(async (tx) => {
				await createSqlSamlAssertionReplayStore(tx).consume('raced');
				consumed.resolve();
				await commit.promise;
			}),
		);

		await consumed.promise;
		const loser = assert.rejects(
			second.run((scope) =>
				createSqlSamlAssertionReplayStore(scope.resolve(DATABASE_SESSION_TOKEN)).consume('raced'),
			),
			/replay/,
		);

		// The second application waits for the first one's transaction before it has an answer.
		const observer = new SQL(database.url, { max: 1 });

		try {
			while (
				!(
					await observer`SELECT pid FROM pg_stat_activity
						WHERE datname = current_database() AND wait_event_type = 'Lock'`
				).length
			) {
				await Bun.sleep(5);
			}
		} finally {
			await observer.close();
			commit.resolve();
		}

		await winner;
		await loser;
	} finally {
		// The owner stops last: stopping it drops the database.
		assert.equal((await second.stop()).successful, true);
		assert.equal((await first.stop()).successful, true);
	}
});
