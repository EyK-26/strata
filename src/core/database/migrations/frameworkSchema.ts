import { auditLogStatements } from '../../audit/auditSchema';
import { createOutboxMigration } from '../../events/outbox/migration';

import { migrationFactoryOptions } from './factoryOptions';
import type { Migration } from './types';

const FAILED_JOB_STATEMENTS: readonly string[] = [
	`CREATE TABLE failed_job (
    id SERIAL PRIMARY KEY,
    job_name TEXT NOT NULL,
    job_id TEXT NOT NULL,
    handoff TEXT,
    delivery_key TEXT UNIQUE,
    payload JSONB NOT NULL,
    exception TEXT NOT NULL,
    failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
	'CREATE INDEX idx_failed_job_failed_at ON failed_job (failed_at)',
];

const TABLES = 'strata_outbox_delivery, strata_outbox_event, audit_log, failed_job';

// Row security is switched off so that history hidden by a policy fails the check, not passes it.
const GUARDED_DROP = `
DO $framework_rollback$
DECLARE
  previous_row_security TEXT := current_setting('row_security');
BEGIN
  PERFORM set_config('row_security','off',true);
  LOCK TABLE ${TABLES} IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM failed_job) OR EXISTS (SELECT 1 FROM audit_log)
    OR EXISTS (SELECT 1 FROM strata_outbox_delivery WHERE status <> 'completed') THEN
    RAISE EXCEPTION 'Cannot roll back the framework schema while it holds failed jobs, audit entries or undelivered events.';
  END IF;
  DROP TABLE ${TABLES};
  PERFORM set_config('row_security',previous_row_security,true);
END;
$framework_rollback$;`;

/** The tables the framework itself writes: failed jobs, the audit log and the outbox. */
function createFrameworkSchemaMigration(name: string, options?: { rls?: boolean }): Migration {
	const { rls } = migrationFactoryOptions('createFrameworkSchemaMigration', options, ['rls']);

	const outbox = createOutboxMigration(name, { rls });

	return {
		name,
		async up(database) {
			for (const statement of [...FAILED_JOB_STATEMENTS, ...auditLogStatements(rls)]) {
				await database.unsafe(statement);
			}

			await outbox.up(database);
		},
		async down(database, context) {
			await database.unsafe(context?.operation === 'fresh' ? `DROP TABLE ${TABLES}` : GUARDED_DROP);
		},
	};
}

export { createFrameworkSchemaMigration };
