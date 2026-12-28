import { enableWorkspaceRlsSql, RLS_HELPER_SQL } from '../workspace/enableWorkspaceRls';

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
    workspace_id INTEGER,
    trace_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    exported_at TIMESTAMPTZ
  )`,
		'CREATE INDEX idx_audit_log_pending ON audit_log (id) WHERE exported_at IS NULL',
		...(rls
			? [
					'CREATE INDEX idx_audit_log_workspace_id ON audit_log(workspace_id,id)',
					RLS_HELPER_SQL,
					enableWorkspaceRlsSql('audit_log'),
				]
			: []),
	];
}

export { auditLogStatements };
