import { describe, expect, spyOn, test } from 'bun:test';

import { redactAuditPayload } from '../../src/core/audit/auditPayload';
import {
	type AuditExportSql,
	createAuditExporter,
} from '../../src/core/audit/exportAuditLogs';
import { writeAuditEvent } from '../../src/core/audit/writeAuditEvent';
import { runWithAuthUser } from '../../src/core/auth/authContext';
import type { DatabaseSession, SqlStatement } from '../../src/core/database/session';
import { dialectFor } from '../../src/core/database/sqlDialects';

function rejectingSession(onExecute: (statement: SqlStatement) => never): DatabaseSession {
	return {
		dialect: dialectFor('pgsql'),
		capabilities: {
			driver: 'pgsql',
			transactions: true,
			savepoints: true,
			rowLocks: true,
			postgresRls: true,
			cancellableCheckout: false,
			observableCheckout: false,
			isolatedDiscard: false,
		},
		async execute(statement) {
			return onExecute(statement);
		},
		transaction() {
			throw new Error('Unexpected transaction.');
		},
		connection() {
			throw new Error('Unexpected connection selection.');
		},
		model() {
			throw new Error('Unexpected model lookup.');
		},
		repository() {
			throw new Error('Unexpected repository lookup.');
		},
	};
}

describe('audit boundary validation without a database', () => {
	test('rejects JSON values that are not root objects', () => {
		// JavaScript callers can supply JSON arrays despite the object-only public type.
		// @ts-expect-error Audit payloads require an object, not an array.
		expect(() => redactAuditPayload(['visible'])).toThrow('Audit payload must be a JSON object.');
		// @ts-expect-error Audit payloads require an object, not a scalar.
		expect(() => redactAuditPayload('visible')).toThrow('Audit payload must be a JSON object.');
		expect(redactAuditPayload({ nested: ['visible'], token: 'secret' })).toEqual({
			nested: ['visible'],
			token: '[REDACTED]',
		});
	});

	test('rejects absent required action and subject type before executing SQL', async () => {
		let executions = 0;
		const selected = rejectingSession(() => {
			executions++;
			throw new Error('Unexpected SQL.');
		});

		// @ts-expect-error Runtime callers can omit a required action.
		await expect(writeAuditEvent(selected, { subjectType: 'task' })).rejects.toThrow(
			'Audit action and subject type are required.',
		);
		// @ts-expect-error Runtime callers can omit a required subject type.
		await expect(writeAuditEvent(selected, { action: 'task.updated' })).rejects.toThrow(
			'Audit action and subject type are required.',
		);
		expect(executions).toBe(0);
	});

	test('validates explicit actor IDs and gives them precedence over ambient authentication', async () => {
		const statements: SqlStatement[] = [];
		const boundary = new Error('SQL boundary reached');
		const selected = rejectingSession((statement) => {
			statements.push(statement);
			throw boundary;
		});
		const event = { action: 'task.updated', subjectType: 'task' };

		await runWithAuthUser({ id: 91 }, async () => {
			await expect(writeAuditEvent(selected, event, { userId: 0 })).rejects.toThrow(
				'Audit identifiers must be positive safe integers or null.',
			);
			expect(statements).toHaveLength(0);
			await expect(writeAuditEvent(selected, event, { userId: 7 })).rejects.toBe(boundary);
			await expect(writeAuditEvent(selected, event, { userId: null })).rejects.toBe(boundary);
		});

		expect(statements).toHaveLength(2);
		expect(statements[0]?.params[0]).toBe(7);
		expect(statements[1]?.params[0]).toBeNull();
		expect(statements.every((statement) => statement.text.includes('INSERT INTO audit_log'))).toBe(
			true,
		);
	});
});

describe('audit export time budget without external services', () => {
	const environment = {
		APP_ENV: 'test',
		SIEM_EXPORT_URL: 'https://hooks.example.com/audit',
		SIEM_EXPORT_MAX_DURATION_MS: '10',
	};

	test('stops before SQL when the monotonic deadline has already elapsed', async () => {
		let executions = 0;
		const runSql: AuditExportSql = async () => {
			executions++;
			throw new Error('Unexpected SQL.');
		};
		const now = spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValueOnce(110);

		try {
			const exporter = createAuditExporter({ runSql, environment });

			await expect(exporter()).resolves.toBe(0);
			expect(executions).toBe(0);
		} finally {
			now.mockRestore();
		}
	});

	test('aborts pending SQL with a timeout reason and clears its budget timer', async () => {
		const originalSetTimeout = globalThis.setTimeout;
		const timer = originalSetTimeout(() => {}, 60000);
		let expire: (() => void) | undefined;
		let observedSignal: AbortSignal | undefined;
		let executions = 0;
		const runSql: AuditExportSql = async (_work, signal) => {
			executions++;
			observedSignal = signal;

			if (!signal) {
				throw new Error('The exporter must supply its budget signal.');
			}

			return new Promise<never>((_resolve, reject) => {
				signal.addEventListener('abort', () => reject(signal.reason), { once: true });
			});
		};
		const schedule = spyOn(globalThis, 'setTimeout').mockImplementationOnce((callback) => {
			expire = () => callback();

			return timer;
		});
		const clear = spyOn(globalThis, 'clearTimeout');
		const now = spyOn(performance, 'now').mockReturnValue(100);

		try {
			const pending = createAuditExporter({ runSql, environment })();
			const rejection = expect(pending).rejects.toMatchObject({
				name: 'TimeoutError',
				message: 'Audit export time budget expired.',
			});

			expect(executions).toBe(1);
			expect(observedSignal?.aborted).toBe(false);
			expect(schedule).toHaveBeenCalledWith(expect.any(Function), 10);

			if (!expire) {
				throw new Error('The exporter must schedule its budget timer.');
			}

			expire();
			await rejection;
			expect(observedSignal?.aborted).toBe(true);
			expect(observedSignal?.reason).toBeInstanceOf(DOMException);
			expect(clear).toHaveBeenCalledWith(timer);
		} finally {
			clearTimeout(timer);
			now.mockRestore();
			clear.mockRestore();
			schedule.mockRestore();
		}
	});
});
