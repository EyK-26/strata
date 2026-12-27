import { auditLogStatements } from '../../audit/auditSchema';
import { createOutboxMigration, GUARDED_OUTBOX_TABLES } from '../../events/outbox/migration';

import { migrationFactoryOptions } from './factoryOptions';
import { whileTablesEmptySql } from './rollbackGuard';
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

/** One row per scheduled task: who runs it, and the last minute that ran. */
const SCHEDULED_RUN_STATEMENT = `CREATE TABLE scheduled_run (
    task TEXT PRIMARY KEY,
    occurrence BIGINT NOT NULL,
    token UUID NOT NULL,
    lease_until TIMESTAMPTZ NOT NULL,
    finished BIGINT NOT NULL DEFAULT 0
  )`;

const TABLES = 'strata_outbox_delivery, strata_outbox_event, audit_log, failed_job, scheduled_run';

const GUARDED_DROP = whileTablesEmptySql({
	tables: [...GUARDED_OUTBOX_TABLES, 'audit_log', 'failed_job'],
	message:
		'Cannot roll back the framework schema while it holds failed jobs, audit entries or undelivered events.',
	statements: [`DROP TABLE ${TABLES}`],
});

/** The tables the framework itself writes: failed jobs, the audit log, the outbox and scheduled runs. */
function createFrameworkSchemaMigration(name: string, options?: { rls?: boolean }): Migration {
	const { rls } = migrationFactoryOptions('createFrameworkSchemaMigration', options, ['rls']);

	const outbox = createOutboxMigration(name, { rls });

	return {
		name,
		async up(database) {
			for (const statement of [
				...FAILED_JOB_STATEMENTS,
				SCHEDULED_RUN_STATEMENT,
				...auditLogStatements(rls),
			]) {
				await database.unsafe(statement);
			}

			await outbox.up(database);
		},
		async down(database) {
			await database.unsafe(GUARDED_DROP);
		},
	};
}

export { createFrameworkSchemaMigration, SCHEDULED_RUN_STATEMENT };
