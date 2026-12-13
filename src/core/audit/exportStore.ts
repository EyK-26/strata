import type { SelectedSession } from '../contracts/persistence';

type AuditExportSql = <T>(
	work: (selected: SelectedSession) => Promise<T>,
	signal?: AbortSignal,
) => Promise<T>;

type PendingAuditLog = {
	id: string;
	user_id: number | null;
	action: string;
	subject_type: string;
	subject_id: number | null;
	payload: Record<string, unknown>;
	ip_address: string | null;
	user_agent: string | null;
	checksum: string | null;
	tenant_id: number | null;
	trace_id: string | null;
	created_at: Date;
};

/** The supplied scope selects the application's connection and trusted SQL policy. */
async function readPendingAuditLogs(
	runSql: AuditExportSql,
	batchSize: number,
	signal?: AbortSignal,
): Promise<PendingAuditLog[]> {
	signal?.throwIfAborted();

	return runSql(async (selected) => {
		const rows = await selected.execute<PendingAuditLog>({
			text: `SELECT id::text AS id,user_id,action,subject_type,subject_id,payload,ip_address,user_agent,checksum,tenant_id,trace_id,created_at
        FROM audit_log WHERE exported_at IS NULL ORDER BY audit_log.id LIMIT ${selected.dialect.placeholder(1)}`,
			params: [batchSize],
		});

		return rows.map((row) => ({
			...row,
			created_at: new Date(row.created_at),
			payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload,
		}));
	}, signal);
}

async function acknowledgeAuditLogs(
	runSql: AuditExportSql,
	ids: readonly (string | number)[],
	signal?: AbortSignal,
): Promise<void> {
	signal?.throwIfAborted();

	if (ids.length === 0) {
		return;
	}

	await runSql(async (selected) => {
		await selected.execute({
			text: `UPDATE audit_log SET exported_at = ${selected.dialect.nowExpression()}
        WHERE exported_at IS NULL AND id IN (${ids.map((_, index) => selected.dialect.placeholder(index + 1)).join(',')})`,
			params: ids,
		});
	}, signal);
}

export type { AuditExportSql };
export { acknowledgeAuditLogs, readPendingAuditLogs };
