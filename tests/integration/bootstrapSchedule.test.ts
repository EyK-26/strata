import { afterEach, describe, expect, mock, test } from 'bun:test';

import { createAppSchedule } from '#bootstrap/schedule';
import { type AuditExportSql, createAuditExporter } from '#core/audit/exportAuditLogs';
import { createDatabaseBindings } from '#core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { createApplication } from '#core/runtime/application';
import { runDueScheduledTasks } from '#core/scheduler/schedule';

import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import {
	createIsolatedPostgres,
	isolatedConnection,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
} from '../helpers/isolatedPostgres';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { stubRuns } from '../helpers/scheduledRuns';

// These tests exercise callbacks directly, not scheduler admission/ownership.
const callbackContext = {
	taskName: 'callback-test',
	occurrenceId: '0',
	scheduledAt: new Date(0),
	signal: new AbortController().signal,
	assertOwnership: async () => {},
};

const originalFetch = globalThis.fetch;

function captureConsole(): {
	logs: string[];
	errors: string[];
	restore: () => void;
} {
	const logs: string[] = [];

	const errors: string[] = [];

	const originalLog = console.log;

	const originalError = console.error;

	console.log = (...args: unknown[]) => {
		logs.push(args.map(String).join(' '));
	};
	console.error = (...args: unknown[]) => {
		errors.push(args.map(String).join(' '));
	};

	return {
		logs,
		errors,
		restore: () => {
			console.log = originalLog;
			console.error = originalError;
		},
	};
}

let app: ReturnType<typeof createApplication> | undefined;

const runSql: AuditExportSql = (work) => {
	if (!app) {
		throw new Error('Schedule application has not started');
	}

	return app.run((scope) =>
		scope.resolve(DATABASE_SESSION_TOKEN).connection('main').transaction(work),
	);
};

async function insertPendingAuditLogs(count: number): Promise<void> {
	await runSql(async (database) => {
		for (let index = 0; index < count; index++) {
			await database.execute({
				text: "INSERT INTO audit_log (user_id,action,subject_type,subject_id,payload,tenant_id,created_at) VALUES (1,'task.created','task',$1,$2,1,CURRENT_TIMESTAMP)",
				params: [10 + index, { title: `Schedule export ${index}` }],
			});
		}
	});
}

afterEach(async () => {
	globalThis.fetch = originalFetch;
	delete process.env.SIEM_EXPORT_URL;
	delete process.env.SIEM_EXPORT_FORMAT;
	delete process.env.SIEM_EXPORT_BATCH_SIZE;
	delete process.env.SIEM_EXPORT_TOKEN;

	if (app) {
		expect((await app.stop()).successful).toBe(true);
		app = undefined;
	}
});

describe('bootstrap schedule', () => {
	test('credential pruning requires its selected invocation and stops on lost ownership', async () => {
		const options = {
			environment: {},
			auditExport: async () => 0,
			invoke: async () => {
				throw new Error('ordinary invocation must not run credential pruning');
			},
		};

		const table = 'sessions';

		const due = new Date('2026-01-02T03:15:00Z');

		const task = createAppSchedule({
			...options,
			authCredentialPruning: { tables: [table] },
		})
			.dueOccurrences(due)
			.map(({ task }) => task)
			.find(({ name }) => name === 'auth-credential-prune');

		if (!task) {
			throw new Error('Expected credential pruning on the quarter hour.');
		}

		await expect(task.run(callbackContext)).rejects.toThrow('operations database');

		const invoke = mock(async () => {
			throw new Error('pruning invoked after losing ownership');
		});

		const guarded = createAppSchedule({
			...options,
			authCredentialPruning: { invoke, tables: [table] },
		})
			.dueOccurrences(due)
			.map(({ task }) => task)
			.find(({ name }) => name === task.name);

		if (!guarded) {
			throw new Error('Expected credential pruning.');
		}

		await expect(
			guarded.run({
				...callbackContext,
				assertOwnership: async () => {
					throw new Error('ownership lost');
				},
			}),
		).rejects.toThrow('ownership lost');
		expect(invoke).not.toHaveBeenCalled();
	});

	test('registers only enabled audit exports and runs them in the owning application', async () => {
		const previousSiemExport = process.env.FEATURE_SIEM_EXPORT;

		const output = captureConsole();

		try {
			const isolated = await createIsolatedPostgres('b4_schedule');

			app = createApplication({
				providers: [isolatedPostgresProvider(isolated)],
				services: createDatabaseBindings({
					default: 'main',
					connections: { main: isolatedConnection(isolated) },
				}),
			});
			await startIsolatedPostgresApplication(app, [isolated]);
			await runSql((database) =>
				database.execute({
					text: 'CREATE TABLE audit_log (id BIGSERIAL PRIMARY KEY, user_id INTEGER, action TEXT, subject_type TEXT, subject_id INTEGER, payload JSONB, tenant_id INTEGER, created_at TIMESTAMPTZ, exported_at TIMESTAMPTZ, ip_address TEXT, user_agent TEXT, checksum TEXT, trace_id TEXT)',
					params: [],
				}),
			);
			const schedule = (enabled: boolean) => {
				const environment = { ...process.env, FEATURE_SIEM_EXPORT: String(enabled) };

				return createAppSchedule({
					environment,
					auditExport: createAuditExporter({ environment, runSql }),
					invoke: (envelope, work) => {
						if (!app) {
							throw new Error('Schedule application has not started');
						}

						return createPersistenceInvocation(app, 'main')(envelope, work);
					},
				});
			};

			const disabled = schedule(false);

			expect(disabled.tasksList()).toEqual([]);
			process.env.FEATURE_SIEM_EXPORT = 'true';
			process.env.SIEM_EXPORT_URL = 'http://1.1.1.1/siem-schedule';

			await insertPendingAuditLogs(3);

			globalThis.fetch = mock(() =>
				Promise.resolve(new Response('accepted', { status: 200 })),
			) as unknown as typeof fetch;

			expect(disabled.dueOccurrences(new Date())).toEqual([]);
			const tasks = schedule(true).tasksList();

			expect(tasks.map((task) => task.name)).toEqual(['audit-export']);
			const [enabledExport] = tasks;

			await enabledExport?.run(callbackContext);
			expect(output.logs.some((line) => line.includes('Exported 3 audit log entries'))).toBe(true);

			await enabledExport?.run(callbackContext);
			expect(
				output.logs.filter((line) => line.includes('Exported 0 audit log entries')),
			).toHaveLength(0);

			await insertPendingAuditLogs(1);
			globalThis.fetch = mock(() =>
				Promise.resolve(new Response('fail', { status: 503 })),
			) as unknown as typeof fetch;

			const withOther = schedule(true);

			const ran: string[] = [];

			withOther.command('* * * * *', 'other', () => {
				ran.push('other');
			});

			await expect(
				runDueScheduledTasks(withOther, new Date(), { runs: stubRuns() }),
			).rejects.toMatchObject({
				failedTasks: ['audit-export'],
				errors: [new Error('SIEM export failed with status 503.')],
			});
			expect(ran).toEqual(['other']);
		} finally {
			output.restore();
			restoreEnvVar('FEATURE_SIEM_EXPORT', previousSiemExport);
		}
	});
});
