import { currentAuthUser } from '../auth/authContext';
import type { SelectedSession } from '../contracts/persistence';
import { currentRequestMeta } from '../http/requestMetaContext';
import { currentTenant } from '../tenant/tenantContext';
import { currentTraceId } from '../tracing/traceContext';

import { redactAuditPayload } from './auditPayload';

interface AuditEvent {
	readonly action: string;
	readonly subjectType: string;
	readonly subjectId?: number | null;
	readonly payload?: Readonly<Record<string, unknown>>;
	readonly previousPayload?: Readonly<Record<string, unknown>> | null;
}

/** Application-established metadata, never copied from an HTTP body or unverified job payload. */
interface AuditEventContext {
	readonly userId?: number | null;
	readonly tenantId?: number | null;
	readonly traceId?: string | null;
	readonly ipAddress?: string | null;
	readonly userAgent?: string | null;
	readonly signal?: AbortSignal;
}

function identifier(value: unknown): number | null {
	if (value === undefined || value === null) {
		return null;
	}

	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
		throw new TypeError('Audit identifiers must be positive safe integers or null.');
	}

	return value;
}

function containsControl(value: string): boolean {
	for (const character of value) {
		const code = character.charCodeAt(0);

		if (code < 32 || code === 127) {
			return true;
		}
	}

	return false;
}

function text(value: unknown, maximum: number, required = false): string | null {
	if (value === undefined || value === null) {
		if (required) {
			throw new TypeError('Audit action and subject type are required.');
		}

		return null;
	}

	if (typeof value !== 'string' || value.length > maximum || containsControl(value)) {
		throw new TypeError('Audit metadata contains invalid text.');
	}

	const result = value.trim();

	if (required && !result) {
		throw new TypeError('Audit action and subject type are required.');
	}

	return result;
}

/** Insert into the selected transaction/policy; the caller owns commit, rollback and retry. */
async function writeAuditEvent(
	selected: SelectedSession,
	event: AuditEvent,
	context: AuditEventContext = {},
): Promise<number> {
	const signal = context.signal;

	signal?.throwIfAborted();

	const user = currentAuthUser();

	const request = currentRequestMeta();

	const actorId = user?.id;

	const userId =
		context.userId === undefined
			? identifier(
					typeof actorId === 'string' && /^[1-9]\d*$/.test(actorId) ? Number(actorId) : actorId,
				)
			: identifier(context.userId);

	const tenantId = identifier(
		context.tenantId === undefined ? currentTenant()?.id : context.tenantId,
	);

	const payload = redactAuditPayload(event.payload);

	const previous = event.previousPayload == null ? null : redactAuditPayload(event.previousPayload);

	const action = text(event.action, 255, true);

	const subjectType = text(event.subjectType, 255, true);

	const subjectId = identifier(event.subjectId);

	const traceId = text(context.traceId === undefined ? currentTraceId() : context.traceId, 255);

	const ipAddress = text(
		context.ipAddress === undefined ? request.ipAddress : context.ipAddress,
		255,
	);

	const userAgent = text(
		context.userAgent === undefined ? request.userAgent : context.userAgent,
		255,
	);

	const encoded = JSON.stringify(payload);

	const before = previous === null ? null : JSON.stringify(previous);

	if (Buffer.byteLength(encoded) + Buffer.byteLength(before ?? '') > 65536) {
		throw new TypeError('Audit payload exceeds 65536 bytes.');
	}

	const checksum = new Bun.CryptoHasher('sha256')
		.update(JSON.stringify([userId, tenantId, action, subjectType, subjectId, payload, previous]))
		.digest('hex');

	const values = [
		userId,
		action,
		subjectType,
		subjectId,
		payload,
		previous,
		ipAddress,
		userAgent,
		checksum,
		tenantId,
		traceId,
	];

	const [row] = await selected.execute<{ id: string }>({
		text: `INSERT INTO audit_log
      (user_id,action,subject_type,subject_id,payload,previous_payload,ip_address,user_agent,checksum,tenant_id,trace_id)
      VALUES (${values.map((_, index) => selected.dialect.placeholder(index + 1)).join(',')})
      RETURNING id::text AS id`,
		params: values,
	});

	signal?.throwIfAborted();

	if (!row) {
		throw new Error('Audit event insertion returned no receipt.');
	}

	const id = Number(row.id);

	if (!Number.isSafeInteger(id) || id < 1) {
		throw new TypeError('Audit event identifier cannot be represented as a safe integer.');
	}

	return id;
}

export type { AuditEvent, AuditEventContext };
export { writeAuditEvent };
