import { whileTablesEmptySql } from '../database/migrations/rollbackGuard';
import type { Migration } from '../database/migrations/types';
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
			const drop = 'DROP TABLE audit_log';

			await database.unsafe(
				context?.operation === 'fresh'
					? drop
					: whileTablesEmptySql({
							tables: ['audit_log'],
							message: 'Cannot roll back audit_log while it contains data.',
							statements: [drop],
						}),
			);
		},
	};
}

export { auditLogStatements, createAuditLogMigration };
