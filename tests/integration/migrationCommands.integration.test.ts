import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMigrationCommands } from '../../src/bootstrap/migrationCommands.ts';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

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
	withIsolatedPostgres(async (database) => {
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
				DATABASE_URL: database.url,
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
	withIsolatedPostgres(async (database) => {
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
				DATABASE_URL: database.url,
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
