import { describe, expect, test } from 'bun:test';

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

/** Runs `work` against a started application on its own database; stopping drops the database. */
async function withSession(work: (session: DatabaseSession) => Promise<void>) {
	const database = await createIsolatedPostgres('b4_tx');

	const app = createApplication({
		providers: [isolatedPostgresProvider(database)],
		services: createDatabaseBindings({
			default: 'main',
			connections: { main: isolatedConnection(database) },
		}),
	});

	await startIsolatedPostgresApplication(app, [database]);
	try {
		await app.run((scope) => work(scope.resolve(DATABASE_SESSION_TOKEN)));
	} finally {
		await app.stop();
	}
}

describe('published PostgreSQL async transactions', () => {
	const run = (
		session: Pick<DatabaseSession, 'execute'>,
		text: string,
		params: readonly unknown[] = [],
	) => session.execute({ text, params });

	test('Date bindings preserve positional parameters and UTC timestamps', async () => {
		await withSession(async (session) => {
			await run(session, 'CREATE TABLE stamps (id INTEGER PRIMARY KEY, stamp TIMESTAMPTZ)');
			await run(session, 'INSERT INTO stamps VALUES ($1, $2)', [1, null]);
			const stamp = new Date('2026-10-09T12:00:00.000Z');

			await session.transaction(async (tx) => {
				expect(
					await run(tx, 'UPDATE stamps SET stamp=$1 WHERE id=$2 RETURNING id, stamp', [stamp, 1]),
				).toEqual([{ id: 1, stamp }]);
				expect(await run(tx, 'SELECT id FROM stamps WHERE stamp=$1 AND id=$2', [stamp, 1])).toEqual(
					[{ id: 1 }],
				);
			});
			await expect(
				run(session, 'INSERT INTO stamps VALUES ($1, $2)', [2, new Date(Number.NaN)]),
			).rejects.toThrow();
			expect(await run(session, 'SELECT id FROM stamps ORDER BY id')).toEqual([{ id: 1 }]);
		});
	});

	test('a transaction commits awaited handle writes', async () => {
		await withSession(async (session) => {
			await run(session, 'CREATE TABLE effects (value INTEGER UNIQUE)');
			await session.transaction(async (tx) => {
				await run(tx, 'INSERT INTO effects VALUES ($1)', [1]);
				await Bun.sleep(5);
				await run(tx, 'INSERT INTO effects VALUES ($1)', [2]);
			});
			expect(await run(session, 'SELECT value FROM effects ORDER BY value')).toEqual([
				{ value: 1 },
				{ value: 2 },
			]);
		});
	});

	test('a transaction rolls back awaited writes after async failure', async () => {
		await withSession(async (session) => {
			await run(session, 'CREATE TABLE effects (value INTEGER UNIQUE)');
			await expect(
				session.transaction(async (tx) => {
					await run(tx, 'INSERT INTO effects VALUES (1)');
					await Promise.resolve();
					throw new Error('failed');
				}),
			).rejects.toThrow('failed');
			expect(await run(session, 'SELECT * FROM effects')).toEqual([]);
		});
	});

	test('a transaction handle is refused after its transaction ends', async () => {
		await withSession(async (session) => {
			await run(session, 'CREATE TABLE effects (value INTEGER UNIQUE)');
			let stale: Pick<DatabaseSession, 'execute'> | undefined;

			await session.transaction(async (tx) => {
				stale = tx;
				await run(tx, 'INSERT INTO effects VALUES (1)');
			});
			await expect(
				run(stale as Pick<DatabaseSession, 'execute'>, 'SELECT * FROM effects'),
			).rejects.toThrow('transaction scope is not active');
			expect(await run(session, 'SELECT value FROM effects')).toEqual([{ value: 1 }]);
		});
	});

	test('a deferred constraint failure at COMMIT rolls back and leaves the session usable', async () => {
		await withSession(async (session) => {
			await run(session, 'CREATE TABLE parent (id INTEGER PRIMARY KEY)');
			await run(
				session,
				'CREATE TABLE child (parent INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)',
			);
			await expect(
				session.transaction((tx) => run(tx, 'INSERT INTO child VALUES (42)')),
			).rejects.toThrow();
			expect(await run(session, 'SELECT * FROM child')).toEqual([]);
			await session.transaction((tx) => run(tx, 'INSERT INTO parent VALUES (42)'));
			expect(await run(session, 'SELECT id FROM parent')).toEqual([{ id: 42 }]);
		});
	});
});

function gate() {
	let resolve = () => {};

	const promise = new Promise<void>((done) => {
		resolve = done;
	});

	return { promise, resolve };
}

async function bounded<T>(work: Promise<T>, label: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;

	try {
		return await Promise.race([
			work,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 3000);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

test('outsider reads never see a rolled-back writer and a later root commits after it', async () => {
	const database = await createIsolatedPostgres('b4_txqueue');

	const app = createApplication({
		providers: [isolatedPostgresProvider(database)],
		services: createDatabaseBindings({
			default: 'main',
			connections: { main: isolatedConnection(database) },
		}),
	});

	const entered = gate();

	const release = gate();

	const failures: unknown[] = [];

	const pending: Promise<unknown>[] = [];

	const marker = new Error('rollback first writer');

	try {
		await startIsolatedPostgresApplication(app, [database]);
		await app.run((scope) =>
			scope
				.resolve(DATABASE_SESSION_TOKEN)
				.execute({ text: 'CREATE TABLE queued_rows(id INTEGER PRIMARY KEY)', params: [] }),
		);
		const first = app.run((scope) =>
			scope.resolve(DATABASE_SESSION_TOKEN).transaction(async (tx) => {
				await tx.execute({ text: 'INSERT INTO queued_rows VALUES (1)', params: [] });
				entered.resolve();
				await release.promise;
				throw marker;
			}),
		);

		const observed = first.then(
			() => {
				throw new Error('Expected writer rollback');
			},
			(error) => {
				expect(error).toBe(marker);
			},
		);

		pending.push(observed);
		void first.catch(() => entered.resolve());
		await bounded(entered.promise, 'first PostgreSQL writer');
		const second = app.run((scope) =>
			scope.resolve(DATABASE_SESSION_TOKEN).transaction(async (tx) => {
				await tx.execute({ text: 'INSERT INTO queued_rows VALUES (2)', params: [] });
			}),
		);

		pending.push(second);
		const outsider = app.run((scope) =>
			scope
				.resolve(DATABASE_SESSION_TOKEN)
				.execute<{ id: number }>({ text: 'SELECT id FROM queued_rows ORDER BY id', params: [] }),
		);

		pending.push(outsider);
		// The outsider reads while the writer is still open: the uncommitted row is invisible.
		expect(await bounded(outsider, 'PostgreSQL outsider read')).not.toContainEqual({ id: 1 });
		release.resolve();
		await bounded(Promise.all([observed, second]), 'PostgreSQL writer termination');
		expect(
			await app.run((scope) =>
				scope
					.resolve(DATABASE_SESSION_TOKEN)
					.execute({ text: 'SELECT id FROM queued_rows ORDER BY id', params: [] }),
			),
		).toEqual([{ id: 2 }]);
	} catch (error) {
		failures.push(error);
	} finally {
		release.resolve();
		const results = await Promise.allSettled(pending);

		for (const result of results) {
			if (result.status === 'rejected') {
				failures.push(result.reason);
			}
		}

		try {
			const stopped = await app.stop();

			if (!stopped.successful) {
				failures.push(new Error('PostgreSQL cleanup failed', { cause: stopped }));
			}
		} catch (error) {
			failures.push(error);
		}
	}

	if (failures.length === 1) {
		throw failures[0];
	}

	if (failures.length) {
		throw new AggregateError(failures, 'PostgreSQL transaction and cleanup failed');
	}
});
