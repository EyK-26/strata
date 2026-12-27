import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { rollbackDatabase, runPendingMigrations } from '#core/database/migrations/runner';
import type { Migration, MigrationDatabase } from '#core/database/migrations/types';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { bounded, deferred } from '../fixtures/applicationOwnershipSupport';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

function postgres(work: (first: SQL, second: SQL) => Promise<void>) {
	return withIsolatedPostgres(async (database) => {
		const first = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		const second = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await work(first, second);
		} finally {
			await Promise.all([first.close(), second.close()]);
		}
	}, 'migration_interleave');
}

/** Pause after the real PostgreSQL COMMIT has released its advisory transaction lock. */
function pauseAfterFirstCommit(
	sql: SQL,
	entered: ReturnType<typeof deferred<void>>,
	resume: ReturnType<typeof deferred<void>>,
): MigrationDatabase {
	let committed = false;

	return {
		unsafe: async <T>(text: string, params: readonly unknown[] = []) =>
			[...(await sql.unsafe(text, [...params]))] as T[],
		async begin(work) {
			await sql.begin(async (selected) => {
				await work(selected);
			});

			if (!committed) {
				committed = true;
				entered.resolve();
				await resume.promise;
			}
		},
	};
}

test('migrate refuses a removed dependency before applying its next migration', () =>
	postgres(async (first, second) => {
		const committed = deferred();

		const resume = deferred();

		let childUpCalls = 0;

		const parent: Migration = {
			name: '001_parent',
			async up(db) {
				await db.unsafe('CREATE TABLE parent_rows(id INTEGER PRIMARY KEY)');
			},
			async down(db) {
				await db.unsafe('DROP TABLE parent_rows');
			},
		};

		const child: Migration = {
			name: '002_child',
			async up(db) {
				childUpCalls++;
				await db.unsafe('CREATE TABLE child_rows(parent_id INTEGER REFERENCES parent_rows)');
			},
			async down(db) {
				await db.unsafe('DROP TABLE child_rows');
			},
		};

		const migrating = runPendingMigrations(pauseAfterFirstCommit(first, committed, resume), [
			parent,
			child,
		]);

		void migrating.catch(() => {});
		try {
			await bounded(committed.promise, 'parent migration commit');
			expect(await rollbackDatabase(second, [parent])).toBe(1);
			resume.resolve();
			await expect(bounded(migrating)).rejects.toMatchObject({
				message: 'Migration 002_child failed during up.',
				cause: { message: 'Applied migration history changed during migrate. Retry the command.' },
			});
			expect(childUpCalls).toBe(0);
			expect(await first.unsafe('SELECT name FROM framework_migrations')).toEqual([]);
			expect(
				await first.unsafe(
					"SELECT to_regclass('parent_rows') AS parent, to_regclass('child_rows') AS child",
				),
			).toEqual([{ parent: null, child: null }]);
		} finally {
			resume.resolve();
			await migrating.catch(() => {});
		}
	}));

test.each([1, 2])(
	'rollback refuses a migration reapplied in batch %i after its plan was read',
	(batch) =>
		postgres(async (first, second) => {
			const planned = deferred();

			const resume = deferred();

			let generation = 0;

			let downCalls = 0;

			const base: Migration = {
				name: '001_base',
				async up(db) {
					await db.unsafe('CREATE TABLE base_rows(id INTEGER PRIMARY KEY)');
				},
				async down(db) {
					downCalls++;
					await db.unsafe('DROP TABLE base_rows');
				},
			};

			const child: Migration = {
				name: '002_child',
				async up(db) {
					await db.unsafe(
						'CREATE TABLE child_rows(generation INTEGER, parent_id INTEGER REFERENCES base_rows)',
					);
					await db.unsafe('INSERT INTO child_rows(generation) VALUES($1)', [++generation]);
				},
				async down(db) {
					downCalls++;
					await db.unsafe('DROP TABLE child_rows');
				},
			};

			const migrations = [base, child];

			expect(await runPendingMigrations(first, migrations)).toBe(2);
			const rollingBack = rollbackDatabase(
				pauseAfterFirstCommit(first, planned, resume),
				migrations,
			);

			void rollingBack.catch(() => {});
			try {
				await bounded(planned.promise, 'rollback history snapshot');
				expect(await rollbackDatabase(second, migrations)).toBe(2);

				if (batch === 1) {
					expect(await runPendingMigrations(second, migrations)).toBe(2);
				} else {
					expect(await runPendingMigrations(second, [base])).toBe(1);
					expect(await runPendingMigrations(second, migrations)).toBe(1);
				}

				expect(
					await second.unsafe('SELECT name, batch FROM framework_migrations ORDER BY name'),
				).toEqual([
					{ name: base.name, batch: 1 },
					{ name: child.name, batch },
				]);
				expect(downCalls).toBe(2);
				resume.resolve();
				await expect(bounded(rollingBack)).rejects.toMatchObject({
					message:
						'Migration 002_child failed during down. None of the 2 migrations in this transaction was rolled back.',
					cause: {
						message: 'Applied migration history changed during rollback. Retry the command.',
					},
				});
				expect(downCalls).toBe(2);
				expect(await first.unsafe('SELECT generation FROM child_rows')).toEqual([
					{ generation: 2 },
				]);
				expect(
					await first.unsafe('SELECT name, batch FROM framework_migrations ORDER BY name'),
				).toEqual([
					{ name: base.name, batch: 1 },
					{ name: child.name, batch },
				]);
			} finally {
				resume.resolve();
				await rollingBack.catch(() => {});
			}
		}),
);

test('rollback skips history already removed by a completed competing rollback', () =>
	postgres(async (first, second) => {
		const planned = deferred();

		const resume = deferred();

		let downCalls = 0;

		const migration: Migration = {
			name: '001_once',
			async up(db) {
				await db.unsafe('CREATE TABLE once_rows(id INTEGER)');
			},
			async down(db) {
				downCalls++;
				await db.unsafe('DROP TABLE once_rows');
			},
		};

		expect(await runPendingMigrations(first, [migration])).toBe(1);
		const rollingBack = rollbackDatabase(pauseAfterFirstCommit(first, planned, resume), [
			migration,
		]);

		void rollingBack.catch(() => {});
		try {
			await bounded(planned.promise, 'rollback history snapshot');
			expect(await rollbackDatabase(second, [migration])).toBe(1);
			resume.resolve();
			expect(await bounded(rollingBack)).toBe(0);
			expect(downCalls).toBe(1);
			expect(await first.unsafe('SELECT name FROM framework_migrations')).toEqual([]);
			expect(await first.unsafe("SELECT to_regclass('once_rows') AS name")).toEqual([
				{ name: null },
			]);
		} finally {
			resume.resolve();
			await rollingBack.catch(() => {});
		}
	}));
