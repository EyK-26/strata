import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQL } from 'bun';

import { createMigrationCommands } from '../../src/bootstrap/migrationCommands.ts';
import { testEnvironment } from '../../src/bootstrap/testing.ts';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { withMigrationPostgres } from '../helpers/migrationPostgres';

function migrationSource(
	name: string,
	table: string,
	down = `DROP TABLE ${table}`,
	transactional = true,
) {
	return `export default {
	name: '${name}',
	transactional: ${transactional},
	async up(db) { await db.unsafe('CREATE TABLE ${table} (id INTEGER)'); },
	async down(db) { await db.unsafe(${JSON.stringify(down)}); },
};
`;
}

test('an application runs migrate, status, rollback, fresh and schema work on its own database', () =>
	withMigrationPostgres(async (database) => {
		const directory = await mkdtemp(join(tmpdir(), 'strata-migration-commands-'));

		try {
			await writeFile(join(directory, '001_first.ts'), migrationSource('001_first', 'first_table'));
			await writeFile(
				join(directory, '002_second.ts'),
				migrationSource('002_second', 'second_table'),
			);

			const migrations = createMigrationCommands({
				directory,
				tenancy: 'none',
				defaults: {},
				database: (environment) => ({ url: environment.DATABASE_URL ?? '', max: 1 }),
			});

			const environment = {
				APP_ENV: 'test',
				DATABASE_URL: database.runtimeUrl,
				MIGRATION_DATABASE_URL: database.url,
			};

			const lines: string[] = [];

			const log = (line: string) => lines.push(line);

			expect(await migrations.migrate(environment, { log })).toBe(2);
			expect(lines).toEqual(['Migrating 001_first...', 'Migrating 002_second...']);
			expect(
				(await migrations.status(environment)).map(({ name, status }) => ({ name, status })),
			).toEqual([
				{ name: '001_first', status: 'up' },
				{ name: '002_second', status: 'up' },
			]);

			const tables = await migrations.withDatabase(environment, async (db) =>
				[
					...(await db.unsafe<{ name: string }>(
						"SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
					)),
				].map((row) => row.name),
			);

			expect(tables).toEqual(['first_table', 'framework_migrations', 'second_table']);

			lines.length = 0;
			expect(await migrations.rollback(environment, { log })).toBe(2);
			// Transactional downs commit together, so both report after the batch commits.
			expect(lines).toEqual([
				'Rolling back 002_second...',
				'Rolling back 001_first...',
				'Rolled back 002_second.',
				'Rolled back 001_first.',
			]);
			expect((await migrations.status(environment)).map(({ status }) => status)).toEqual([
				'pending',
				'pending',
			]);

			await migrations.migrate(environment, { log });
			await migrations.withDatabase(environment, async (db) => {
				await db.unsafe('INSERT INTO first_table (id) VALUES (1)');
			});
			await migrations.fresh(environment);
			expect(
				await migrations.withDatabase(environment, async (db) => [
					...(await db.unsafe('SELECT id FROM first_table')),
				]),
			).toEqual([]);
			expect((await migrations.status(environment)).map(({ status }) => status)).toEqual([
				'up',
				'up',
			]);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}, 'migration_commands'));

// A nontransactional down commits on its own, so the batch stops part way.
test('a failing down reports the migrations already rolled back and keeps the rest applied', () =>
	withMigrationPostgres(async (database) => {
		const directory = await mkdtemp(join(tmpdir(), 'strata-migration-commands-'));

		try {
			await writeFile(
				join(directory, '001_kept.ts'),
				migrationSource('001_kept', 'kept_table', 'SELECT missing_column FROM kept_table'),
			);
			await writeFile(
				join(directory, '002_undone.ts'),
				migrationSource('002_undone', 'undone_table', 'DROP TABLE undone_table', false),
			);

			const migrations = createMigrationCommands({
				directory,
				tenancy: 'none',
				defaults: {},
				database: (environment) => ({ url: environment.DATABASE_URL ?? '', max: 1 }),
			});

			const environment = {
				APP_ENV: 'test',
				DATABASE_URL: database.runtimeUrl,
				MIGRATION_DATABASE_URL: database.url,
			};

			const lines: string[] = [];

			await migrations.migrate(environment, { log: () => {} });
			await expect(
				migrations.rollback(environment, { log: (line) => lines.push(line) }),
			).rejects.toThrow('001_kept');
			expect(lines).toEqual([
				'Rolling back 002_undone...',
				'Rolled back 002_undone.',
				'Rolling back 001_kept...',
			]);
			expect(
				(await migrations.status(environment)).map(({ name, status }) => ({ name, status })),
			).toEqual([
				{ name: '001_kept', status: 'up' },
				{ name: '002_undone', status: 'pending' },
			]);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}, 'migration_partial'));

test('all public migration operations reject a resolver targeting development without touching its sentinel or cluster roles', () =>
	withIsolatedPostgres(async (development) => {
		await withIsolatedPostgres(async (isolated) => {
			const sql = new SQL(development.url);

			const directory = await mkdtemp(join(tmpdir(), 'strata-migration-safeguards-'));

			let provisions = 0;

			let callbacks = 0;

			try {
				await sql.unsafe('CREATE SCHEMA development_sentinel');
				await sql.unsafe(
					"CREATE TABLE development_sentinel.records (value text); INSERT INTO development_sentinel.records VALUES ('untouched')",
				);
				await writeFile(
					join(directory, '001_marker.ts'),
					migrationSource('001_marker', 'unexpected_migration'),
				);
				const roles = await sql.unsafe(
					'SELECT rolname, rolsuper, rolcreaterole, rolbypassrls FROM pg_roles ORDER BY rolname',
				);

				const migrations = createMigrationCommands({
					directory,
					tenancy: 'none',
					defaults: { DATABASE_URL: development.url },
					database: () => ({ url: development.url }),
					ensureDatabase: async () => {
						provisions++;
					},
				});

				const environment = {
					APP_ENV: 'test',
					APP_DATABASE_URL: isolated.url,
					DATABASE_URL: isolated.url,
					TEST_DATABASE_URL: isolated.url,
					MIGRATION_DATABASE_URL: isolated.url,
					TEST_MIGRATION_DATABASE_URL: isolated.url,
				};

				for (const operation of [
					'migrate',
					'rollback',
					'status',
					'fresh',
					'withDatabase',
				] as const) {
					await expect(
						operation === 'withDatabase'
							? migrations.withDatabase(environment, async () => {
									callbacks++;
								})
							: migrations[operation](environment),
					).rejects.toThrow('database resolver must use TEST_DATABASE_URL');
				}

				const pooled = new URL(development.url);

				pooled.hostname = 'pooler.invalid';
				const maintenance = new URL(development.url);

				maintenance.pathname = '/postgres';
				const defaultMigrations = createMigrationCommands({
					directory,
					tenancy: 'none',
					defaults: { DATABASE_URL: pooled.href, MIGRATION_DATABASE_URL: maintenance.href },
					database: () => ({ url: development.url }),
					ensureDatabase: async () => {
						provisions++;
					},
				});

				const conflictingDefaults = {
					...environment,
					APP_DATABASE_URL: development.url,
					DATABASE_URL: development.url,
					TEST_DATABASE_URL: development.url,
					MIGRATION_DATABASE_URL: development.url,
					TEST_MIGRATION_DATABASE_URL: development.url,
				};

				for (const operation of [
					'migrate',
					'rollback',
					'status',
					'fresh',
					'withDatabase',
				] as const) {
					await expect(
						operation === 'withDatabase'
							? defaultMigrations.withDatabase(conflictingDefaults, async () => {
									callbacks++;
								})
							: defaultMigrations[operation](conflictingDefaults),
					).rejects.toThrow('application default MIGRATION_DATABASE_URL');
				}

				expect(provisions).toBe(0);
				expect(callbacks).toBe(0);
				expect([...(await sql.unsafe('SELECT value FROM development_sentinel.records'))]).toEqual([
					{ value: 'untouched' },
				]);
				expect([
					...(await sql.unsafe("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")),
				]).toEqual([]);
				expect([
					...(await sql.unsafe(
						'SELECT rolname, rolsuper, rolcreaterole, rolbypassrls FROM pg_roles ORDER BY rolname',
					)),
				]).toEqual([...roles]);
			} finally {
				await sql.close();
				await rm(directory, { recursive: true, force: true });
			}
		}, 'migration_selected');
	}, 'migration_sentinel'));

test('valid isolated testEnvironment migrations use the selected database and retain development sentinels', () =>
	withIsolatedPostgres(async (development) => {
		await withMigrationPostgres(async (isolated) => {
			const sql = new SQL(development.url);

			const directory = await mkdtemp(join(tmpdir(), 'strata-test-environment-'));

			try {
				await sql.unsafe(
					"CREATE TABLE sentinel (value text); INSERT INTO sentinel VALUES ('development')",
				);
				await writeFile(
					join(directory, '001_isolated.ts'),
					migrationSource('001_isolated', 'isolated_table'),
				);
				const migrations = createMigrationCommands({
					directory,
					tenancy: 'none',
					defaults: { DATABASE_URL: development.url },
					database: (environment) => ({ url: environment.APP_DATABASE_URL ?? '' }),
				});

				const environment = testEnvironment(
					{ DATABASE_URL: development.url, TEST_DATABASE_URL: isolated.runtimeUrl },
					{ rls: false },
				);

				if (!environment) {
					throw new Error('test configuration missing');
				}

				// testEnvironment intentionally clears administrative credentials. Supplying the
				// selected test owner is the explicit migration-capable form of that environment.
				const migrationEnvironment = {
					...environment,
					MIGRATION_DATABASE_URL: isolated.url,
					TEST_MIGRATION_DATABASE_URL: isolated.url,
				};

				expect(await migrations.migrate(migrationEnvironment, { log: () => undefined })).toBe(1);
				expect((await migrations.status(migrationEnvironment))[0]?.status).toBe('up');
				await migrations.fresh(migrationEnvironment);
				expect(await migrations.rollback(migrationEnvironment, { log: () => undefined })).toBe(1);
				expect([...(await sql.unsafe('SELECT value FROM sentinel'))]).toEqual([
					{ value: 'development' },
				]);
			} finally {
				await sql.close();
				await rm(directory, { recursive: true, force: true });
			}
		}, 'valid_selected');
	}, 'valid_sentinel'));
