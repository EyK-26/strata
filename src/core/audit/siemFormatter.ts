import { redactAuditPayload } from './auditPayload';

interface SiemAuditEvent {
	event_id?: string;
	timestamp: string;
	event_type: string;
	/** Exact decimal text when the stored identifier exceeds Number.MAX_SAFE_INTEGER. */
	actor_user_id: number | string | null;
	tenant_id: number | null;
	trace_id: string | null;
	action: string;
	subject_type: string;
	subject_id: number | string | null;
	ip_address: string | null;
	user_agent: string | null;
	checksum: string | null;
	payload: Record<string, unknown>;
}

function formatSiemAuditEvent(
	input: {
		id?: string | number | bigint;
		action: string;
		subject_type: string;
		subject_id: number | string | null;
		user_id: number | string | null;
		tenant_id?: number | null;
		trace_id?: string | null;
		ip_address?: string | null;
		user_agent?: string | null;
		checksum?: string | null;
		payload?: Record<string, unknown>;
		created_at: Date;
	},
	eventType = 'strata.audit',
): SiemAuditEvent {
	return {
		...(input.id === undefined ? {} : { event_id: String(input.id) }),
		timestamp: input.created_at.toISOString(),
		event_type: eventType,
		actor_user_id: input.user_id,
		tenant_id: input.tenant_id ?? null,
		trace_id: input.trace_id ?? null,
		action: input.action,
		subject_type: input.subject_type,
		subject_id: input.subject_id,
		ip_address: input.ip_address ?? null,
		user_agent: input.user_agent ?? null,
		checksum: input.checksum ?? null,
		payload: redactAuditPayload(input.payload),
	};
}

function cefValue(value: unknown, header = false): string {
	const text = String(value ?? '')
		.replaceAll('\\', '\\\\')
		.replaceAll('\r', '\\r')
		.replaceAll('\n', '\\n');

	return header ? text.replaceAll('|', '\\|') : text.replaceAll('=', '\\=');
}

function formatCefLine(event: SiemAuditEvent, displayName = 'Strata'): string {
	const extension = [
		...(event.event_id === undefined ? [] : [`externalId=${event.event_id}`]),
		`rt=${cefValue(event.timestamp)}`,
		`suid=${cefValue(event.actor_user_id ?? 'unknown')}`,
		`cs1=${cefValue(event.action)}`,
		`cs1Label=Action`,
		`cs2=${cefValue(event.subject_type)}`,
		`cs2Label=SubjectType`,
		`cs3=${cefValue(event.subject_id ?? '')}`,
		`cs3Label=SubjectId`,
		`src=${cefValue(event.ip_address ?? '')}`,
		`request=${cefValue(event.trace_id ?? '')}`,
	].join(' ');

	return `CEF:0|${cefValue(displayName, true)}|API|1.0|${cefValue(event.action, true)}|${cefValue(event.subject_type, true)}|5|${extension}`;
}

export type { SiemAuditEvent };
export { formatCefLine, formatSiemAuditEvent };
