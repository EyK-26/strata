import type { SelectedSession } from '../contracts/persistence';

type AuditExportSql = <T>(
	work: (selected: SelectedSession) => Promise<T>,
	signal?: AbortSignal,
) => Promise<T>;

/** Identifiers beyond JavaScript's safe-integer range stay exact as decimal text. */
type AuditIdentifier = number | string;

type PendingAuditLog = {
	id: string;
	user_id: AuditIdentifier | null;
	action: string;
	subject_type: string;
	subject_id: AuditIdentifier | null;
	payload: Record<string, unknown>;
	ip_address: string | null;
	user_agent: string | null;
	checksum: string | null;
	tenant_id: number | null;
	trace_id: string | null;
	created_at: Date;
};

/**
 * The framework writer stores safe integers only. A BIGINT written out of band can exceed
 * Number.MAX_SAFE_INTEGER; it is exported as exact decimal text instead of blocking export.
 */
function readIdentifier(value: number | string | null): AuditIdentifier | null {
	if (value === null) {
		return null;
	}

	const identifier = Number(value);

	if (Number.isSafeInteger(identifier)) {
		return identifier;
	}

	return String(value);
}

/** The supplied scope selects the application's connection and trusted SQL policy. */
async function readPendingAuditLogs(
	runSql: AuditExportSql,
	batchSize: number,
	signal?: AbortSignal,
): Promise<PendingAuditLog[]> {
	signal?.throwIfAborted();

	return runSql(async (selected) => {
		const rows = await selected.execute<
			Omit<PendingAuditLog, 'user_id' | 'subject_id'> & {
				user_id: number | string | null;
				subject_id: number | string | null;
			}
		>({
			text: `SELECT id::text AS id,user_id,action,subject_type,subject_id,payload,ip_address,user_agent,checksum,tenant_id,trace_id,created_at
        FROM audit_log WHERE exported_at IS NULL ORDER BY audit_log.id LIMIT ${selected.dialect.placeholder(1)}`,
			params: [batchSize],
		});

		return rows.map((row) => ({
			...row,
			user_id: readIdentifier(row.user_id),
			subject_id: readIdentifier(row.subject_id),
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
