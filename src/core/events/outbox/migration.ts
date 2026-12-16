import { guardMigrationRollback } from '../../database/migrations/rollbackGuard';
import type { Migration } from '../../database/migrations/types';
import type { DatabaseDriver } from '../../database/schema/driver';
import { dialectFor } from '../../database/sqlDialects';

const outboxRetentionIndexSql =
	'CREATE INDEX IF NOT EXISTS strata_outbox_retention ON strata_outbox_event (created_at, id)';

/** Infrastructure tables belong to core; apps choose the file migration name and RLS mode. */
function createOutboxMigration(
	name: string,
	driver: DatabaseDriver,
	options: { rls?: boolean } = {},
): Migration {
	// A migration written for a driver this release cannot run fails when it is declared.
	dialectFor(driver);

	return {
		name,
		async up(db) {
			await db.unsafe(`CREATE TABLE IF NOT EXISTS strata_outbox_event (
        id VARCHAR(64) PRIMARY KEY, name VARCHAR(128) NOT NULL, version INTEGER NOT NULL CHECK (version > 0),
        tenant_id BIGINT, payload TEXT NOT NULL, created_at BIGINT NOT NULL,
        publication_token VARCHAR(64) NOT NULL, traceparent VARCHAR(55))`);
			await db.unsafe(`CREATE TABLE IF NOT EXISTS strata_outbox_delivery (
        event_id VARCHAR(64) NOT NULL,
        listener_name VARCHAR(128) NOT NULL, status VARCHAR(16) NOT NULL CHECK (status IN ('pending', 'processing', 'failed', 'completed')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0), max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
        available_at BIGINT NOT NULL, lease_token VARCHAR(64), lease_until BIGINT,
        completed_at BIGINT, error_code VARCHAR(64), error_message VARCHAR(256), PRIMARY KEY (event_id, listener_name),
        FOREIGN KEY (event_id) REFERENCES strata_outbox_event(id) ON DELETE CASCADE)`);

			await db.unsafe(
				'CREATE INDEX IF NOT EXISTS strata_outbox_due ON strata_outbox_delivery (status, available_at, event_id, listener_name)',
			);
			await db.unsafe(
				'CREATE INDEX IF NOT EXISTS strata_outbox_expired ON strata_outbox_delivery (status, lease_until, event_id, listener_name)',
			);
			await db.unsafe(outboxRetentionIndexSql);

			if (options.rls) {
				await db.unsafe(`ALTER TABLE strata_outbox_event ENABLE ROW LEVEL SECURITY`);
				await db.unsafe(`ALTER TABLE strata_outbox_event FORCE ROW LEVEL SECURITY`);
				await db.unsafe(`DROP POLICY IF EXISTS strata_outbox_scope ON strata_outbox_event`);
				await db.unsafe(`CREATE POLICY strata_outbox_scope ON strata_outbox_event USING (
          tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::bigint OR
          (tenant_id IS NULL AND NULLIF(current_setting('app.tenant_id', true), '') IS NULL))`);
				await db.unsafe(`ALTER TABLE strata_outbox_delivery ENABLE ROW LEVEL SECURITY`);
				await db.unsafe(`ALTER TABLE strata_outbox_delivery FORCE ROW LEVEL SECURITY`);
				await db.unsafe(`DROP POLICY IF EXISTS strata_outbox_scope ON strata_outbox_delivery`);
				await db.unsafe(`CREATE POLICY strata_outbox_scope ON strata_outbox_delivery USING (
          EXISTS (SELECT 1 FROM strata_outbox_event WHERE id = strata_outbox_delivery.event_id))`);
			}
		},
		async down(db, context) {
			await guardMigrationRollback(context, {
				async hasHistory() {
					const [row] = await db.unsafe<{ pending: number }>(
						"SELECT COUNT(*) AS pending FROM strata_outbox_delivery WHERE status <> 'completed'",
					);

					return Number(row?.pending) > 0;
				},
				message: 'Cannot drop outbox tables while undelivered events remain.',
			});
			await db.unsafe('DROP TABLE strata_outbox_delivery');
			await db.unsafe('DROP TABLE strata_outbox_event');
		},
	};
}

export { createOutboxMigration, outboxRetentionIndexSql };
