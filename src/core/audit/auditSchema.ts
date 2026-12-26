import { enableTenantRlsSql, RLS_HELPER_SQL } from '../tenant/enableTenantRls';

function auditLogStatements(rls = false): string[] {
	return [
		`CREATE TABLE audit_log (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT,
    action TEXT NOT NULL,
    subject_type TEXT NOT NULL,
    subject_id BIGINT,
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
		'CREATE INDEX idx_audit_log_pending ON audit_log (id) WHERE exported_at IS NULL',
		...(rls
			? [
					'CREATE INDEX idx_audit_log_tenant_id ON audit_log(tenant_id,id)',
					RLS_HELPER_SQL,
					enableTenantRlsSql('audit_log'),
				]
			: []),
	];
}

export { auditLogStatements };
