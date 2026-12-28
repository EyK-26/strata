import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQL } from 'bun';

import { NAME_FIELD } from '#cli/scaffold/fields';
import { renderTableMigration, type TableMigration } from '#cli/scaffold/renderTableMigration';
import { rollbackDatabase, runPendingMigrations } from '#core/database/migrations/runner';
import type { Migration } from '#core/database/migrations/types';
import { RLS_HELPER_SQL } from '#core/workspace/enableWorkspaceRls';

import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../../helpers/isolatedPostgres';
import { repoRoot } from '../../unit/cli/helpers';

/** Load a rendered migration with its package import pointed at this checkout. */
async function load(directory: string, migration: TableMigration): Promise<Migration> {
	const file = join(directory, `${migration.name}.ts`);

	await writeFile(
		file,
		renderTableMigration(migration).replace(
			'"@getstrata/framework/database"',
			JSON.stringify(join(repoRoot, 'src/core/database/migrations/declaration.ts')),
		),
	);

	return (await import(file)).default;
}

const cases: readonly { migration: TableMigration; insert: string }[] = [
	{
		migration: { name: 'create_widgets', table: 'widgets', key: 'id', keyType: 'serial' },
		insert: 'INSERT INTO widgets DEFAULT VALUES',
	},
	{
		migration: { name: 'create_counters', table: 'counters', key: 'counter', keyType: 'serial' },
		insert: 'INSERT INTO counters DEFAULT VALUES',
	},
	{
		migration: { name: 'create_products', table: 'products', key: 'sku', keyType: 'text' },
		insert: "INSERT INTO products (sku) VALUES ('kept')",
	},
	{
		migration: {
			name: 'create_tickets',
			table: 'module_tickets',
			key: 'id',
			keyType: 'serial',
			fields: [NAME_FIELD],
			workspace: true,
		},
		insert: "INSERT INTO module_tickets (workspace_id, name) VALUES (1, 'kept')",
	},
];

test('scaffolded table migrations apply, keep their rows on rollback and roll back empty', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		const directory = await mkdtemp(join(tmpdir(), 'strata-scaffold-migrations-'));

		try {
			await db.unsafe(RLS_HELPER_SQL);
			await db.unsafe('CREATE TABLE workspaces (id SERIAL PRIMARY KEY)');
			await db.unsafe('INSERT INTO workspaces DEFAULT VALUES');
			for (const { migration, insert } of cases) {
				const loaded = await load(directory, migration);

				await runPendingMigrations(db, [loaded]);
				await db.unsafe(insert);
				await expect(rollbackDatabase(db, [loaded])).rejects.toThrow(
					`Cannot roll back ${migration.table} while it contains data.`,
				);
				await db.unsafe(`DELETE FROM ${migration.table}`);
				expect(await rollbackDatabase(db, [loaded])).toBe(1);
				expect(await db.unsafe(`SELECT to_regclass('${migration.table}')::text AS name`)).toEqual([
					{ name: null },
				]);
			}

			const [rls] = await db.unsafe(
				"SELECT count(*)::int AS policies FROM pg_policy WHERE polname = 'workspace_isolation'",
			);

			// Every table was dropped, its policy with it.
			expect(rls).toEqual({ policies: 0 });
		} finally {
			await rm(directory, { recursive: true, force: true });
			await db.close();
		}
	}, 'scaffold_tables'));
