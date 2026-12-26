import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQL } from 'bun';

import { migrateDatabase, rollbackDatabase } from '#core/database/migrations/runner';
import type { Migration } from '#core/database/migrations/types';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { withMigrationPostgres } from '../helpers/migrationPostgres';
import { writeSourceTsconfig } from '../helpers/sourceTsconfig';
import { writeFakeApplication } from '../unit/cli/fakeApplication';

test('rollback steps use application history across backfilled batches', () =>
	withIsolatedPostgres(async ({ url }) => {
		const db = new SQL({ ...postgresUrlOptions(url), max: 1 });

		const down: string[] = [];

		function migration(name: string): Migration {
			return {
				name,
				async up() {},
				async down() {
					down.push(name);
				},
			};
		}

		const base = migration('001_base');

		const early = migration('002_early');

		const later = migration('003_later');

		const inventory = [base, early, later];

		try {
			expect(await migrateDatabase(db, [base])).toBe(1);
			expect(await migrateDatabase(db, [base, later])).toBe(1);
			expect(await migrateDatabase(db, inventory)).toBe(1);
			expect(await rollbackDatabase(db, inventory, { step: 2 })).toBe(2);
			expect(down).toEqual(['002_early', '003_later']);
			expect(await db.unsafe('SELECT name FROM framework_migrations')).toEqual([
				{ name: '001_base' },
			]);
		} finally {
			await db.close();
		}
	}, 'migration_rollback_ord'));

test('ordinary rollback reverses a batch with mixed transaction modes and tied timestamps', () =>
	withIsolatedPostgres(async ({ url }) => {
		const db = new SQL({ ...postgresUrlOptions(url), max: 1 });

		const down: string[] = [];

		function migration(name: string, up: string, undo: string, transactional = true): Migration {
			return {
				name,
				transactional,
				async up(selected) {
					await selected.unsafe(up);
				},
				async down(selected) {
					await selected.unsafe(undo);
					down.push(name);
				},
			};
		}

		const parent = migration(
			'003_parent',
			'CREATE TABLE parents (id integer PRIMARY KEY)',
			'DROP TABLE parents',
		);

		const index = migration(
			'001_index',
			'CREATE INDEX CONCURRENTLY parents_index ON parents (id)',
			'DROP INDEX CONCURRENTLY parents_index',
			false,
		);

		const child = migration(
			'002_child',
			'CREATE TABLE children (parent integer REFERENCES parents (id))',
			'DROP TABLE children',
		);

		const definitions = [index, child, parent];

		try {
			expect(await migrateDatabase(db, [parent, index, child])).toBe(3);
			await db.unsafe("UPDATE framework_migrations SET run_on = '2025-01-01T00:00:00Z'");
			expect(await rollbackDatabase(db, definitions, { step: 1 })).toBe(1);
			expect(down).toEqual(['002_child']);
			expect(await rollbackDatabase(db, definitions)).toBe(2);
			expect(down).toEqual(['002_child', '001_index', '003_parent']);
			expect(await db.unsafe('SELECT name FROM framework_migrations')).toEqual([]);
		} finally {
			await db.close();
		}
	}, 'migration_rollback_ord'));

test(
	'CLI preview and apply reject drift before a backfill and rollback follows recorded order',
	() =>
		withMigrationPostgres(async ({ url, runtimeUrl }) => {
			const root = await mkdtemp(join(tmpdir(), 'strata-migrate-cli-order-'));

			const directory = join(root, 'migrations');

			const repo = join(import.meta.dir, '../..');

			function cli(...args: string[]) {
				const result = Bun.spawnSync({
					cmd: [
						process.execPath,
						'--no-env-file',
						`--tsconfig-override=${join(root, 'tsconfig.json')}`,
						join(repo, 'packages/strata-framework/cli/cli.ts'),
						...args,
					],
					cwd: root,
					env: {
						...process.env,
						APP_ENV: 'test',
						DATABASE_URL: runtimeUrl,
						APP_DATABASE_URL: runtimeUrl,
						MIGRATION_DATABASE_URL: url,
					},
					stdout: 'pipe',
					stderr: 'pipe',
					timeout: 5000,
				});

				return {
					exit: result.exitCode,
					out: result.stdout.toString(),
					error: result.stderr.toString(),
				};
			}

			function file(name: string, extra = '') {
				return writeFile(
					join(directory, `${name}.ts`),
					`export default {
					name: ${JSON.stringify(name)},
					async up(db) { await db.unsafe('CREATE TABLE migration_${name} (id integer)'); },
					async down(db) { await db.unsafe('DROP TABLE migration_${name}'); },
				};
				${extra}`,
				);
			}

			try {
				await mkdir(directory);
				await writeSourceTsconfig(join(root, 'tsconfig.json'));
				await writeFakeApplication(root, 'app.ts');
				await writeFile(
					join(root, 'app.ts'),
					`
				import { composeMigrationCommands } from ${JSON.stringify(join(repo, 'src/bootstrap/migrationCommands.ts'))};
				export const migrations = composeMigrationCommands({
					directory: ${JSON.stringify(directory)},
					tenancy: 'none',
					defaults: {},
					database: (env) => ({ url: env.DATABASE_URL }),
				}).commands;
			`,
				);

				await file('001_base');
				expect(cli('migrate').exit).toBe(0);
				await file('003_later');
				expect(cli('migrate').exit).toBe(0);
				await file('002_early');
				await file('003_later', '// Drift');
				expect(cli('migrate', '--pretend')).toMatchObject({
					exit: 1,
					error: expect.stringContaining('Applied migrations have changed'),
				});
				expect(cli('migrate')).toMatchObject({
					exit: 1,
					error: expect.stringContaining('The file of applied migration 003_later has changed'),
				});
				expect(cli('migrate:status', '--json')).toMatchObject({
					exit: 0,
					out: expect.stringContaining('"name":"002_early","status":"pending"'),
				});
				await file('003_later');
				expect(cli('migrate', '--pretend')).toMatchObject({ exit: 0, out: '002_early\n' });
				expect(cli('migrate').exit).toBe(0);
				expect(cli('migrate:rollback', '--step', '2')).toEqual({
					exit: 0,
					out: 'Rolling back 002_early...\nRolling back 003_later...\nRolled back 002_early.\nRolled back 003_later.\nRolled back 2 migration(s).\n',
					error: '',
				});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		}, 'migration_cli_order'),
	15_000,
);
