import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';

import { type EnvRecord, isProductionEnv } from '../runtime/appEnv';
import { appKeyPrefix } from '../runtime/appKeyPrefix';
import { safeFetch } from '../security/safeFetch';
import { assertSafeOutboundUrl } from '../security/safeUrl';

import { acknowledgeAuditLogs, type AuditExportSql, readPendingAuditLogs } from './exportStore';
import { formatCefLine, formatSiemAuditEvent } from './siemFormatter';

const SIEM_EXPORT_FORMATS = ['json', 'cef'] as const;

/** The typed SIEM export variables the framework reads, with the defaults it applies. */
const auditExportEnvSchema = defineEnvSchema({
	SIEM_EXPORT_FORMAT: { oneOf: SIEM_EXPORT_FORMATS, default: 'json' },
	SIEM_EXPORT_BATCH_SIZE: { integer: true, minimum: 1, maximum: 10000, default: '100' },
	SIEM_EXPORT_MAX_EVENTS: { integer: true, minimum: 1, maximum: 100000, default: '1000' },
	SIEM_EXPORT_MAX_DURATION_MS: { integer: true, minimum: 1, maximum: 60000, default: '10000' },
});

interface AuditExportConfig {
	endpoint: string;
	format: (typeof SIEM_EXPORT_FORMATS)[number];
	batchSize: number;
	maxEvents: number;
	maxDurationMs: number;
}

function resolveAuditExportConfig(env: EnvRecord = process.env): AuditExportConfig | null {
	const endpoint = env.SIEM_EXPORT_URL?.trim();

	if (!endpoint) {
		return null;
	}

	assertSafeOutboundUrl(endpoint, { allowHttp: !isProductionEnv(env) });

	const values = resolveEnv(auditExportEnvSchema, env);

	return {
		endpoint,
		format: values.SIEM_EXPORT_FORMAT,
		batchSize: values.SIEM_EXPORT_BATCH_SIZE,
		maxEvents: values.SIEM_EXPORT_MAX_EVENTS,
		maxDurationMs: values.SIEM_EXPORT_MAX_DURATION_MS,
	};
}

interface AuditExporterOptions {
	readonly runSql: AuditExportSql;
	readonly environment: EnvRecord;
}

type AuditExporter = (signal?: AbortSignal) => Promise<number>;

/** Capture policy once; each SQL scope settles before the outbound HTTP boundary. */
function createAuditExporter(options: AuditExporterOptions): AuditExporter {
	const env = Object.freeze({ ...options.environment });

	const config = resolveAuditExportConfig(env);

	const runSql = options.runSql;

	const token = env.SIEM_EXPORT_TOKEN;

	const eventType = env.SIEM_EVENT_TYPE?.trim() || `${appKeyPrefix(env)}.audit`;

	const displayName = env.APP_NAME?.trim() || 'Strata';

	return async (callerSignal) => {
		callerSignal?.throwIfAborted();

		if (!config) {
			return 0;
		}

		const deadline = performance.now() + config.maxDurationMs;

		const budget = new AbortController();

		const timeout = setTimeout(
			() => budget.abort(new DOMException('Audit export time budget expired.', 'TimeoutError')),
			config.maxDurationMs,
		);

		const signal = callerSignal ? AbortSignal.any([callerSignal, budget.signal]) : budget.signal;

		let exported = 0;

		try {
			while (exported < config.maxEvents) {
				callerSignal?.throwIfAborted();

				if (performance.now() >= deadline) {
					break;
				}

				signal.throwIfAborted();
				const limit = Math.min(config.batchSize, config.maxEvents - exported);

				// Only the SQL callback owns a transaction; HTTP runs after its settlement.
				const rows = await readPendingAuditLogs(runSql, limit, signal);

				signal.throwIfAborted();

				if (rows.length === 0) {
					break;
				}

				const events = rows.map((row) => formatSiemAuditEvent(row, eventType));

				const body =
					config.format === 'cef'
						? events.map((event) => formatCefLine(event, displayName)).join('\n')
						: JSON.stringify({ events });

				const response = await safeFetch(
					config.endpoint,
					{
						method: 'POST',
						headers: {
							'content-type': config.format === 'cef' ? 'text/plain' : 'application/json',
							...(token ? { authorization: `Bearer ${token}` } : {}),
						},
						body,
						signal,
					},
					{
						allowHttp: !isProductionEnv(env),
						timeoutMs: Math.max(1, deadline - performance.now()),
					},
				);

				try {
					if (!response.ok) {
						throw new Error(`SIEM export failed with status ${response.status}.`);
					}
				} finally {
					await response.body?.cancel();
				}

				signal.throwIfAborted();
				await acknowledgeAuditLogs(
					runSql,
					rows.map((row) => row.id),
					signal,
				);
				exported += rows.length;

				// Stop at the observed end rather than chasing low-volume concurrent arrivals.
				if (rows.length < limit) {
					break;
				}
			}

			return exported;
		} finally {
			clearTimeout(timeout);
		}
	};
}

function exportPendingAuditLogs(
	runSql: AuditExportSql,
	environment: EnvRecord = process.env,
	signal?: AbortSignal,
): Promise<number> {
	return createAuditExporter({ runSql, environment })(signal);
}

export type { AuditExportConfig, AuditExporter, AuditExporterOptions, AuditExportSql };
export type { AuditEvent, AuditEventContext } from './writeAuditEvent';
export { writeAuditEvent } from './writeAuditEvent';
export { createAuditLogMigration } from './auditSchema';
export {
	auditExportEnvSchema,
	createAuditExporter,
	exportPendingAuditLogs,
	resolveAuditExportConfig,
	SIEM_EXPORT_FORMATS,
};
