import type { Migration } from '../database/migrations/types';
import { enableTenantRlsSql, RLS_HELPER_SQL } from '../tenant/enableTenantRls';

function auditLogStatements(
	rls = false,
	identifierType: 'bigint' | 'integer' = 'bigint',
): string[] {
	const sequenceType = identifierType === 'bigint' ? 'BIGSERIAL' : 'SERIAL';

	const columnType = identifierType.toUpperCase();

	return [
		`CREATE TABLE IF NOT EXISTS audit_log (
    id ${sequenceType} PRIMARY KEY,
    user_id ${columnType},
    action TEXT NOT NULL,
    subject_type TEXT NOT NULL,
    subject_id ${columnType},
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    previous_payload JSONB,
    ip_address TEXT,
    user_agent TEXT,
    checksum TEXT,
    tenant_id INTEGER,
    trace_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    exported_at TIMESTAMPTZ
  )`,
		'CREATE INDEX IF NOT EXISTS idx_audit_log_pending ON audit_log (id) WHERE exported_at IS NULL',
		...(rls
			? [
					'CREATE INDEX IF NOT EXISTS idx_audit_log_tenant_id ON audit_log(tenant_id,id)',
					RLS_HELPER_SQL,
					enableTenantRlsSql('audit_log'),
				]
			: []),
	];
}

function auditIdentifierWidthStatements(type: 'bigint' | 'integer'): readonly string[] {
	return [
		`ALTER TABLE audit_log
  ALTER COLUMN id TYPE ${type},
  ALTER COLUMN user_id TYPE ${type},
  ALTER COLUMN subject_id TYPE ${type}`,
		`ALTER SEQUENCE audit_log_id_seq AS ${type}`,
	];
}

/** Apply through the application's normal migration owner so its role grants remain authoritative. */
function createAuditLogMigration(name: string, options: { rls?: boolean } = {}): Migration {
	if (!name.trim()) {
		throw new TypeError('Audit migration name is required.');
	}

	const statements = auditLogStatements(options.rls);

	return {
		name,
		async up(database) {
			for (const statement of statements) {
				await database.unsafe(statement);
			}
		},
		async down(database, context) {
			if (context?.operation === 'fresh') {
				await database.unsafe('DROP TABLE audit_log');

				return;
			}

			await database.unsafe(`
DO $audit_rollback$
DECLARE
  previous_row_security TEXT := current_setting('row_security');
BEGIN
  PERFORM set_config('row_security','off',true);
  LOCK TABLE audit_log IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM audit_log) THEN
    RAISE EXCEPTION 'Cannot roll back audit_log while it contains data.';
  END IF;
  DROP TABLE audit_log;
  PERFORM set_config('row_security',previous_row_security,true);
END;
$audit_rollback$;`);
		},
	};
}

export { auditIdentifierWidthStatements, auditLogStatements, createAuditLogMigration };
