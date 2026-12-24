import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { migrateDatabase, rollbackDatabase } from '@getstrata/core/database/migrations/runner';
import type { Migration } from '@getstrata/core/database/migrations/types';
import { RLS_HELPER_SQL } from '@getstrata/core/tenant/enableTenantRls';
import { SQL } from 'bun';

import { NAME_FIELD } from '../../../packages/strata-cli/src/scaffold/fields';
import {
	renderTableMigration,
	type TableMigration,
} from '../../../packages/strata-cli/src/scaffold/renderTableMigration';
import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../../helpers/isolatedPostgres';
import { repoRoot } from '../../unit/cli/helpers';

/** Load a rendered migration with its package import pointed at this checkout. */
async function load(directory: string, migration: TableMigration): Promise<Migration> {
	const file = join(directory, `${migration.name}.ts`);

	await writeFile(
		file,
		renderTableMigration(migration).replace(
			'"@getstrata/core/database/migrations"',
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
			tenantKey: 'module_tickets_tenant_id_id_idx',
		},
		insert: "INSERT INTO module_tickets (tenant_id, name) VALUES (1, 'kept')",
	},
];

test('scaffolded table migrations apply, keep their rows on rollback and roll back empty', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		const directory = await mkdtemp(join(tmpdir(), 'strata-scaffold-migrations-'));

		try {
			await db.unsafe(RLS_HELPER_SQL);
			await db.unsafe('CREATE TABLE tenant (id SERIAL PRIMARY KEY)');
			await db.unsafe('INSERT INTO tenant DEFAULT VALUES');
			for (const { migration, insert } of cases) {
				const loaded = await load(directory, migration);

				await migrateDatabase(db, [loaded]);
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
				"SELECT count(*)::int AS policies FROM pg_policy WHERE polname = 'tenant_isolation'",
			);

			// Every table was dropped, its policy with it.
			expect(rls).toEqual({ policies: 0 });
		} finally {
			await rm(directory, { recursive: true, force: true });
			await db.close();
		}
	}, 'scaffold_tables'));
