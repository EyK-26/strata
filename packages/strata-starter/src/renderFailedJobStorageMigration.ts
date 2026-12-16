const failedJobStorageMigrationName = '0009_failed_job_storage';

function renderFailedJobStorageMigration(): string {
	return `import type { Migration } from "@getstrata/core/database/migrations/types";

export default {
  name: "${failedJobStorageMigrationName}",
  async up(db) {
    await db.unsafe("ALTER TABLE failed_job ADD COLUMN IF NOT EXISTS delivery_key TEXT");
    await db.unsafe("CREATE UNIQUE INDEX IF NOT EXISTS failed_job_delivery_key_key ON failed_job (delivery_key)");
    await db.unsafe("CREATE INDEX IF NOT EXISTS idx_failed_job_failed_at ON failed_job (failed_at)");
  },
  async down(db) {
    await db.unsafe("DROP INDEX IF EXISTS idx_failed_job_failed_at");
    // Keep recovery identities, including those created before this migration.
  },
} satisfies Migration;
`;
}

export { failedJobStorageMigrationName, renderFailedJobStorageMigration };
