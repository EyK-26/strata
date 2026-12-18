function renderTableMigration(
	migrationName: string,
	table: string,
	primaryKey: string,
	rls?: { index: string; key: string; extraColumns: string },
) {
	return `import { currentSqlDialect } from "@getstrata/core/database/dialect";
import type { Migration } from "@getstrata/core/database/migrations/types";
${rls ? 'import { enableTenantRlsSql } from "@getstrata/core/tenant/enableTenantRls";\n' : ''}
const migration: Migration = {
  name: "${migrationName}",

  async up(db) {
    if (currentSqlDialect().driver !== "pgsql") {
      throw new Error("This migration requires PostgreSQL${rls ? ' RLS' : ''}.");
    }

${
	rls
		? `    // One PostgreSQL query publishes the table and its policy atomically.
    // Foreign keys bypass row-level security. A child table references this one within its
    // tenant through the unique key: FOREIGN KEY (tenant_id, parent_id) REFERENCES
    // "${table}" (tenant_id, ${rls.key}) (constrainedToTenant() in the schema builder).
    await db.unsafe([
      'CREATE TABLE "${table}" (${primaryKey}, tenant_id INTEGER NOT NULL REFERENCES tenant(id)${rls.extraColumns});',
      'CREATE UNIQUE INDEX "${rls.index}" ON "${table}" (tenant_id, ${rls.key});',
      enableTenantRlsSql("${table}"),
    ].join("\\n"));`
		: `    await db.unsafe('CREATE TABLE "${table}" (${primaryKey})');`
}
  },

  async down(db, context) {
    if (currentSqlDialect().driver !== "pgsql") {
      throw new Error("This migration requires PostgreSQL${rls ? ' RLS' : ''}.");
    }

    if (context?.operation === "fresh") {
      await db.unsafe('DROP TABLE "${table}"');

      return;
    }

    await db.unsafe(\`
SET LOCAL row_security = off;
DO $rollback$
BEGIN
  LOCK TABLE "${table}" IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM "${table}") THEN
    RAISE EXCEPTION 'Cannot roll back ${table} while it contains data.';
  END IF;
  DROP TABLE "${table}";
END
$rollback$;
\`);
  },
};

export default migration;
`;
}

export { renderTableMigration };
