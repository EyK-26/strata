import { migrationFactoryOptions } from '../../database/migrations/factoryOptions';
import { whileTablesEmptySql } from '../../database/migrations/rollbackGuard';
import type { Migration } from '../../database/migrations/types';

/** What stops the outbox tables from being dropped. */
const UNDELIVERED_EVENTS = {
	name: 'strata_outbox_delivery',
	holding: "status <> 'completed'",
} as const;

/** Locked in the order publishers write them, so a rollback cannot deadlock with a publication. */
const GUARDED_OUTBOX_TABLES = [
	{ name: 'strata_outbox_event', holding: 'FALSE' },
	UNDELIVERED_EVENTS,
] as const;

/** Infrastructure tables belong to core; apps choose the file migration name and RLS mode. */
function createOutboxMigration(name: string, outboxOptions?: { rls?: boolean }): Migration {
	const options = migrationFactoryOptions('createOutboxMigration', outboxOptions, ['rls']);

	return {
		name,
		async up(db) {
			await db.unsafe(`CREATE TABLE strata_outbox_event (
        id VARCHAR(64) PRIMARY KEY, name VARCHAR(128) NOT NULL, version INTEGER NOT NULL CHECK (version > 0),
        tenant_id BIGINT, payload TEXT NOT NULL, created_at BIGINT NOT NULL,
        publication_token VARCHAR(64) NOT NULL, traceparent VARCHAR(55))`);
			await db.unsafe(`CREATE TABLE strata_outbox_delivery (
        event_id VARCHAR(64) NOT NULL,
        listener_name VARCHAR(128) NOT NULL, status VARCHAR(16) NOT NULL CHECK (status IN ('pending', 'processing', 'failed', 'completed')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0), max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
        available_at BIGINT NOT NULL, lease_token VARCHAR(64), lease_until BIGINT,
        completed_at BIGINT, error_code VARCHAR(64), error_message VARCHAR(256), PRIMARY KEY (event_id, listener_name),
        FOREIGN KEY (event_id) REFERENCES strata_outbox_event(id) ON DELETE CASCADE)`);

			await db.unsafe(
				'CREATE INDEX strata_outbox_due ON strata_outbox_delivery (status, available_at, event_id, listener_name)',
			);
			await db.unsafe(
				'CREATE INDEX strata_outbox_expired ON strata_outbox_delivery (status, lease_until, event_id, listener_name)',
			);
			await db.unsafe(
				'CREATE INDEX strata_outbox_retention ON strata_outbox_event (created_at, id)',
			);

			if (options.rls) {
				await db.unsafe(`ALTER TABLE strata_outbox_event ENABLE ROW LEVEL SECURITY`);
				await db.unsafe(`ALTER TABLE strata_outbox_event FORCE ROW LEVEL SECURITY`);
				await db.unsafe(`CREATE POLICY strata_outbox_scope ON strata_outbox_event USING (
          tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::bigint OR
          (tenant_id IS NULL AND NULLIF(current_setting('app.tenant_id', true), '') IS NULL))`);
				await db.unsafe(`ALTER TABLE strata_outbox_delivery ENABLE ROW LEVEL SECURITY`);
				await db.unsafe(`ALTER TABLE strata_outbox_delivery FORCE ROW LEVEL SECURITY`);
				await db.unsafe(`CREATE POLICY strata_outbox_scope ON strata_outbox_delivery USING (
          EXISTS (SELECT 1 FROM strata_outbox_event WHERE id = strata_outbox_delivery.event_id))`);
			}
		},
		async down(db, context) {
			const drops = ['DROP TABLE strata_outbox_delivery', 'DROP TABLE strata_outbox_event'];

			if (context?.operation === 'fresh') {
				for (const statement of drops) {
					await db.unsafe(statement);
				}

				return;
			}

			await db.unsafe(
				whileTablesEmptySql({
					tables: GUARDED_OUTBOX_TABLES,
					message: 'Cannot drop outbox tables while undelivered events remain.',
					statements: drops,
				}),
			);
		},
	};
}

export { createOutboxMigration, GUARDED_OUTBOX_TABLES };
