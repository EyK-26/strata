import { expect, test } from 'bun:test';

import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { createApplication } from '@getstrata/core/runtime/application';

import {
	createIsolatedPostgres,
	isolatedConnection,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
} from '../helpers/isolatedPostgres';

type Execute = (sql: string, params?: readonly unknown[]) => Promise<readonly unknown[]>;

/** Runs `work` against a started application on its own database; stopping drops the database. */
async function withDatabase(work: (execute: Execute, session: DatabaseSession) => Promise<void>) {
	const database = await createIsolatedPostgres('b4_results');

	const app = createApplication({
		providers: [isolatedPostgresProvider(database)],
		services: createDatabaseBindings({
			default: 'main',
			connections: { main: isolatedConnection(database) },
		}),
	});

	await startIsolatedPostgresApplication(app, [database]);
	try {
		await app.run(async (scope) => {
			const db = scope.resolve(DATABASE_SESSION_TOKEN);

			await work((text, params = []) => db.execute({ text, params }), db);
		});
	} finally {
		await app.stop();
	}
}

test.each(['', '-- trace\n', '/* trace */ ', ' \n/* SELECT ignored */ -- trace\r\n/* second */\t'])(
	'the application session returns native results after SQL prefix %j',
	async (prefix) => {
		await withDatabase(async (execute) => {
			expect(await execute(`${prefix}SELECT $1::int AS value`, [42])).toEqual([{ value: 42 }]);
			expect(await execute(`${prefix}SELECT '-- literal /* intact */' AS value`)).toEqual([
				{ value: '-- literal /* intact */' },
			]);
			expect(
				await execute(
					`${prefix}WITH item AS (SELECT $1::int AS value) SELECT value FROM item`,
					[7],
				),
			).toEqual([{ value: 7 }]);
			expect(await execute(`${prefix}VALUES ($1::int)`, [9])).toEqual([{ column1: 9 }]);
			expect(await execute(`${prefix}SHOW standard_conforming_strings`)).toEqual([
				{ standard_conforming_strings: 'on' },
			]);
			expect((await execute(`${prefix}EXPLAIN SELECT 1`)).length).toBeGreaterThan(0);
			expect(await execute(`${prefix}SELECT 1 AS value WHERE false`)).toEqual([]);
		});
	},
);

test('the application session executes mutations once and returns rows based on statement metadata', async () => {
	await withDatabase(async (execute) => {
		expect(
			await execute(
				'/* schema */ CREATE TABLE items (id INTEGER PRIMARY KEY, value INTEGER, note TEXT)',
			),
		).toEqual([]);
		expect(
			await execute('/* write */ INSERT INTO items VALUES (1, 0, $1)', [
				' RETURNING is literal text ',
			]),
		).toEqual([]);
		expect(await execute('-- increment\nUPDATE items SET value=value+1 RETURNING* ')).toEqual([
			{ id: 1, value: 1, note: ' RETURNING is literal text ' },
		]);
		expect(await execute('UPDATE items SET value=value+1 RETURNING(value)')).toEqual([
			{ value: 2 },
		]);
		expect(
			await execute(
				'WITH delta AS (SELECT 3 AS value) UPDATE items SET value=value+(SELECT value FROM delta)',
			),
		).toEqual([]);
		expect(await execute('SELECT value FROM items')).toEqual([{ value: 5 }]);
		expect(await execute("INSERT INTO items VALUES (2, 6, 'new') RETURNING/* gap */id")).toEqual([
			{ id: 2 },
		]);
		expect(await execute('DELETE FROM items WHERE id=2 RETURNING(id)')).toEqual([{ id: 2 }]);
		expect(await execute("SET application_name = 'b4_results'")).toEqual([]);
		await expect(execute('/* malformed */ SELECT FROM WHERE')).rejects.toThrow();
		expect(await execute('SELECT count(*)::int AS total FROM items')).toEqual([{ total: 1 }]);
	});
});

test('commented results and mutations retain transaction rollback', async () => {
	await withDatabase(async (execute, session) => {
		await execute('CREATE TABLE items (value INTEGER)');
		await execute('INSERT INTO items VALUES (1)');
		const sentinel = new Error('rollback');

		await expect(
			session.transaction(async (tx) => {
				expect(
					await tx.execute({ text: '/* before */ SELECT value FROM items', params: [] }),
				).toEqual([{ value: 1 }]);
				expect(
					await tx.execute({
						text: '-- write\nUPDATE items SET value=value+1 RETURNING(value)',
						params: [],
					}),
				).toEqual([{ value: 2 }]);
				throw sentinel;
			}),
		).rejects.toBe(sentinel);
		expect(await execute('/* after */ SELECT value FROM items')).toEqual([{ value: 1 }]);
	});
});
