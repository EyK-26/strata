import { expect } from 'bun:test';

import { SQL } from 'bun';

import {
	type AuditExportSql,
	createAuditExporter,
	writeAuditEvent,
} from '#core/audit/exportAuditLogs';
import { runWithAuthContext } from '#core/auth/authContext';
import { createServiceToken } from '#core/contracts/token';
import type { SqlStatement } from '#core/database/driverPorts';
import type { DatabaseSession } from '#core/database/session';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { runWithTraceContext } from '#core/tracing/traceContext';
import { grantPostgresAppRolePrivileges } from '#core/workspace/enableWorkspaceRls';
import { runWithWorkspace } from '#core/workspace/workspaceContext';

import { decide } from '../../packages/create-strata/src/decisions.ts';
import { createAccountSchemaMigration } from '../../src/bootstrap/auth/accountSchema';
import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import { auditLogStatements } from '../../src/core/audit/auditSchema';
import { acknowledgeAuditLogs, readPendingAuditLogs } from '../../src/core/audit/exportStore';
import { createFrameworkSchemaMigration } from '../../src/core/database/migrations/frameworkSchema';
import { whileTablesEmptySql } from '../../src/core/database/migrations/rollbackGuard';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withAdminConnection } from '../helpers/adminConnection';
import { postgresAdminTest } from '../helpers/infrastructure';
import { createIsolatedPostgres } from '../helpers/isolatedPostgres';
import {
	createNativePersistenceApplication,
	sessionSql,
} from '../helpers/nativePersistenceApplication';
import { createOperationsRole } from '../helpers/operationsRole';

const refusingDrop = whileTablesEmptySql({
	tables: ['audit_log'],
	message: 'Cannot roll back audit_log while it contains data.',
	statements: ['DROP TABLE audit_log'],
});

for (const workspaces of [false, true]) {
	postgresAdminTest(
		`generated audit schema, writer and bounded exporter use real PostgreSQL ${workspaces ? 'with' : 'without'} workspaces`,
		async () => {
			const restricted = process.env.RLS_TEST_DATABASE_URL ?? process.env.APP_DATABASE_URL;

			if (!restricted) {
				throw new Error('Audit isolation regression requires a restricted PostgreSQL fixture.');
			}

			const database = await createIsolatedPostgres('audit_pipeline');

			let operations: Awaited<ReturnType<typeof createOperationsRole>> | undefined;

			let owner: Awaited<ReturnType<typeof createNativePersistenceApplication>> | undefined;

			let observer: SQL | undefined;

			let receiver: ReturnType<typeof Bun.serve> | undefined;

			const originalFetch = globalThis.fetch;

			let primary: unknown;

			let failed = false;

			try {
				const runtime = new URL(database.url);

				const credentials = new URL(restricted);

				runtime.username = credentials.username;
				runtime.password = credentials.password;
				const connection = { url: runtime.href, max: 1 };

				const plan = decide({ frontend: 'api', workspaces });

				const generated = createFrameworkSchemaMigration('0001_framework', {
					rls: plan.workspaces,
				});

				operations = await createOperationsRole(database.url);
				await withAdminConnection(connection, database.url, async (selected) => {
					await generated.up(selected);
					await createAccountSchemaMigration('0002_account_schema', {
						rls: plan.workspaces,
					}).up(selected);
					// The starter creates 64-bit audit identifiers.
					expect(
						Array.from(
							await selected.unsafe(
								`SELECT column_name, data_type FROM information_schema.columns
										WHERE table_name = 'audit_log' AND column_name IN ('id', 'user_id', 'subject_id')
										ORDER BY column_name`,
							),
						),
					).toEqual(
						['id', 'subject_id', 'user_id'].map((column_name) => ({
							column_name,
							data_type: 'bigint',
						})),
					);
					await selected.unsafe("SELECT setval('audit_log_id_seq',2147483647,true)");
					await grantPostgresAppRolePrivileges(selected, {
						database: database.name,
						role: decodeURIComponent(runtime.username),
					});

					if (workspaces) {
						await selected.unsafe("INSERT INTO workspaces(id,slug) VALUES(1,'first'),(2,'second')");
					}
				});

				const statements: SqlStatement[] = [];

				const operationsSession = createServiceToken<DatabaseSession>('audit.operations');

				let abortOnInsert: (() => void) | undefined;

				const native = await createNativePersistenceApplication(
					{
						main: connection,
						operations: { connection: { url: operations.url, max: 1 }, token: operationsSession },
					},
					(statement) => {
						statements.push(statement);

						if (statement.text.startsWith('INSERT INTO audit_log')) {
							abortOnInsert?.();
						}
					},
				);

				owner = native;
				const invoke = createPersistenceInvocation(native.application, operationsSession);

				let activeSql = 0;

				let backendPid = 0;

				const runSql: AuditExportSql = (work, signal) =>
					invoke(
						{ kind: 'command', actor: { kind: 'system', policy: 'audit.integration' }, signal },
						({ database: selected }) =>
							selected.transaction(
								async (transaction) => {
									activeSql++;
									try {
										const [backend] = await transaction.execute<{ pid: number }>({
											text: 'SELECT pg_backend_pid() AS pid',
											params: [],
										});

										backendPid = backend?.pid ?? 0;

										return await work(transaction);
									} finally {
										activeSql--;
									}
								},
								{ acquisitionSignal: signal },
							),
					);

				const pending = () =>
					runSql(async (selected) => {
						const [row] = await selected.execute<{ n: string }>({
							text: 'SELECT COUNT(*) AS n FROM audit_log WHERE exported_at IS NULL',
							params: [],
						});

						return Number(row?.n);
					});

				const [privileges] = await native.run((selected) =>
					selected.execute<{
						rolsuper: boolean;
						rolbypassrls: boolean;
						insert: boolean;
						sequence: boolean;
					}>({
						text: "SELECT rolsuper,rolbypassrls,has_table_privilege('audit_log','INSERT') AS insert,has_sequence_privilege('audit_log_id_seq','USAGE') AS sequence FROM pg_roles WHERE rolname=current_user",
						params: [],
					}),
				);

				expect(privileges).toMatchObject({
					rolsuper: false,
					rolbypassrls: false,
					insert: true,
					sequence: true,
				});

				const ids: number[] = [];

				ids.push(
					await runWithAuthContext({ isActive: true, authVersion: 0, id: 2147483648 }, null, () =>
						runWithWorkspace({ id: 1, slug: 'first' }, () =>
							runWithRequestMeta({ ipAddress: '127.0.0.1', userAgent: 'Audit fixture' }, () =>
								runWithTraceContext({ traceId: 'trace-one', spanId: 'span-one' }, () =>
									native.workspace(1, (selected) =>
										writeAuditEvent(selected, {
											action: 'task.created',
											subjectType: 'task',
											subjectId: Number.MAX_SAFE_INTEGER,
											payload: { name: 'first', password: 'never-store' },
											previousPayload: { access_token: 'never-store-either' },
										}),
									),
								),
							),
						),
					),
				);
				expect(ids[0]).toBe(2147483648);
				for (let index = 1; index < 7; index++) {
					ids.push(
						await native.workspace(1, (selected) =>
							writeAuditEvent(
								selected,
								{
									action: 'task.changed',
									subjectType: 'task',
									payload: { index },
								},
								{ workspaceId: 1 },
							),
						),
					);
				}

				const otherId = await native.workspace(2, (selected) =>
					writeAuditEvent(
						selected,
						{
							action: 'task.changed',
							subjectType: 'task',
						},
						{ workspaceId: 2 },
					),
				);

				const [first] = await native.workspace(1, (selected) =>
					selected.execute<{
						user_id: string;
						workspace_id: number;
						trace_id: string;
						ip_address: string;
						payload: object;
						previous_payload: object;
						checksum: string;
					}>({ text: 'SELECT * FROM audit_log WHERE id=$1', params: [ids[0]] }),
				);

				expect(first).toMatchObject({
					user_id: '2147483648',
					workspace_id: 1,
					trace_id: 'trace-one',
					ip_address: '127.0.0.1',
					payload: { name: 'first', password: '[REDACTED]' },
					previous_payload: { access_token: '[REDACTED]' },
				});
				expect(/^[0-9a-f]{64}$/.test(first?.checksum ?? '')).toBe(true);
				const rollback = new Error('rollback business and audit transaction');

				await expect(
					native.workspace(1, async (selected) => {
						await writeAuditEvent(
							selected,
							{ action: 'rollback', subjectType: 'task' },
							{ workspaceId: 1 },
						);
						throw rollback;
					}),
				).rejects.toBe(rollback);
				expect(await pending()).toBe(8);

				const abortedWrite = new AbortController();

				const abortedReason = new Error('cancel audit write');

				abortOnInsert = () => abortedWrite.abort(abortedReason);
				await expect(
					native.workspace(1, (selected) =>
						writeAuditEvent(
							selected,
							{ action: 'cancel.write', subjectType: 'task' },
							{ workspaceId: 1, signal: abortedWrite.signal },
						),
					),
				).rejects.toBe(abortedReason);
				abortOnInsert = undefined;
				expect(await pending()).toBe(8);
				const beforeCancelled = statements.length;

				await expect(
					native.workspace(1, (selected) =>
						writeAuditEvent(
							selected,
							{ action: 'cancel.before', subjectType: 'task' },
							{ workspaceId: 1, signal: abortedWrite.signal },
						),
					),
				).rejects.toBe(abortedReason);
				expect(
					statements
						.slice(beforeCancelled)
						.some((statement) => statement.text.startsWith('INSERT INTO audit_log')),
				).toBe(false);
				await acknowledgeAuditLogs(runSql, []);
				for (const event of [
					{ action: '', subjectType: 'task' },
					{ action: 'valid', subjectType: 'x'.repeat(256) },
					{ action: 'valid', subjectType: 'task', subjectId: 0 },
					{ action: 'valid', subjectType: 'task', payload: { value: 'x'.repeat(65537) } },
				]) {
					await expect(
						native.workspace(1, (selected) => writeAuditEvent(selected, event, { workspaceId: 1 })),
					).rejects.toBeInstanceOf(TypeError);
				}

				await expect(
					native.workspace(1, (selected) =>
						writeAuditEvent(
							selected,
							{ action: 'valid', subjectType: 'task' },
							{ workspaceId: 1, traceId: 'invalid\ntrace' },
						),
					),
				).rejects.toBeInstanceOf(TypeError);
				await withAdminConnection(connection, database.url, async (selected) => {
					await selected.unsafe(
						'CREATE FUNCTION skip_audit_fixture() RETURNS trigger LANGUAGE plpgsql AS $audit_skip$ BEGIN RETURN NULL; END; $audit_skip$;',
					);
					await selected.unsafe(
						'CREATE TRIGGER skip_audit_fixture BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION skip_audit_fixture()',
					);
				});
				try {
					await expect(
						native.workspace(1, (selected) =>
							writeAuditEvent(
								selected,
								{ action: 'ignored', subjectType: 'task' },
								{ workspaceId: 1 },
							),
						),
					).rejects.toThrow('Audit event insertion returned no receipt.');
				} finally {
					await withAdminConnection(connection, database.url, async (selected) => {
						await selected.unsafe('DROP TRIGGER skip_audit_fixture ON audit_log');
						await selected.unsafe('DROP FUNCTION skip_audit_fixture()');
					});
				}

				await withAdminConnection(connection, database.url, async (selected) => {
					await selected.unsafe("SELECT setval('audit_log_id_seq',9007199254740991,true)");
				});
				try {
					await expect(
						native.workspace(1, (selected) =>
							writeAuditEvent(
								selected,
								{ action: 'oversized.receipt', subjectType: 'task' },
								{ workspaceId: 1 },
							),
						),
					).rejects.toThrow('Audit event identifier cannot be represented as a safe integer.');
					expect(await pending()).toBe(8);
				} finally {
					await withAdminConnection(connection, database.url, async (selected) => {
						await selected.unsafe("SELECT setval('audit_log_id_seq',2147483748,true)");
					});
				}

				if (workspaces) {
					const visible = await native.run((selected) =>
						selected.execute({
							text: 'SELECT id FROM audit_log',
							params: [],
						}),
					);

					expect(visible).toHaveLength(0);
					await expect(
						native.workspace(1, (selected) =>
							writeAuditEvent(
								selected,
								{
									action: 'wrong.workspace',
									subjectType: 'task',
								},
								{ workspaceId: 2 },
							),
						),
					).rejects.toThrow();
					await acknowledgeAuditLogs((work) => native.workspace(1, work), [ids[0] ?? 0, otherId]);
					expect(await pending()).toBe(7);
					const [other] = await runSql((selected) =>
						selected.execute<{ exported_at: Date | null }>({
							text: 'SELECT exported_at FROM audit_log WHERE id=$1',
							params: [otherId],
						}),
					);

					expect(other?.exported_at).toBeNull();
					await runSql((selected) =>
						selected.execute({ text: 'UPDATE audit_log SET exported_at=NULL', params: [] }),
					);
				}

				if (workspaces) {
					const runtimeRole = decodeURIComponent(runtime.username).replaceAll('"', '""');

					const migrationRole = decodeURIComponent(new URL(database.url).username).replaceAll(
						'"',
						'""',
					);

					await withAdminConnection(connection, database.url, async (selected) => {
						await selected.unsafe(`ALTER TABLE audit_log OWNER TO "${runtimeRole}"`);
					});
					try {
						// FORCE RLS hides rows even from a non-bypass owner; rollback must fail closed.
						await expect(
							native.run((selected) => sessionSql(selected).unsafe(refusingDrop)),
						).rejects.toThrow();
						expect(await pending()).toBe(8);
					} finally {
						await withAdminConnection(connection, database.url, async (selected) => {
							await selected.unsafe(`ALTER TABLE audit_log OWNER TO "${migrationRole}"`);
							await grantPostgresAppRolePrivileges(selected, {
								database: database.name,
								role: decodeURIComponent(runtime.username),
							});
						});
					}
				}

				await expect(
					withAdminConnection(connection, database.url, async (selected) => {
						await selected.unsafe(refusingDrop);
					}),
				).rejects.toThrow('Cannot roll back audit_log while it contains data.');

				observer = new SQL({ ...postgresUrlOptions(database.url), max: 1 });
				const activity = observer;

				const batches: Array<
					Array<{ event_id: string; action: string; payload: Record<string, unknown> }>
				> = [];

				let status = 200;

				let delay = 0;

				let onBatch = () => {};

				receiver = Bun.serve({
					hostname: '127.0.0.1',
					port: 0,
					async fetch(request) {
						const body = (await request.json()) as { events: (typeof batches)[number] };

						expect(activeSql).toBe(0);
						const [state] = await activity.unsafe<Array<{ state: string }>>(
							'SELECT state FROM pg_stat_activity WHERE pid=$1',
							[backendPid],
						);

						expect(state?.state.startsWith('idle in transaction')).toBe(false);
						batches.push(body.events);
						onBatch();

						if (delay) {
							await new Promise((resolve) => setTimeout(resolve, delay));
						}

						return new Response('accepted', { status });
					},
				});
				const endpoint = receiver.url;

				globalThis.fetch = Object.assign(
					async (_input: string | URL | Request, init?: RequestInit) =>
						originalFetch(endpoint, init),
					{ preconnect: originalFetch.preconnect },
				);
				const environment = {
					APP_ENV: 'test',
					APP_KEY_PREFIX: 'audit-fixture',
					SIEM_EXPORT_URL: 'http://1.1.1.1/ingest',
					SIEM_EXPORT_BATCH_SIZE: '2',
					SIEM_EXPORT_MAX_EVENTS: '5',
					SIEM_EXPORT_MAX_DURATION_MS: '10000',
				};

				const exporter = createAuditExporter({ runSql, environment });

				const before = statements.length;

				expect(await exporter()).toBe(5);
				expect(batches.map((batch) => batch.length)).toEqual([2, 2, 1]);
				expect(batches[0]?.[0]).toMatchObject({
					event_id: '2147483648',
					actor_user_id: 2147483648,
					subject_id: Number.MAX_SAFE_INTEGER,
				});
				expect(JSON.stringify(batches).includes('never-store')).toBe(false);
				const acknowledgements = statements
					.slice(before)
					.filter((statement) => statement.text.startsWith('UPDATE audit_log SET exported_at ='));

				expect(acknowledgements.map((statement) => statement.params.length)).toEqual([2, 2, 1]);
				expect(await pending()).toBe(3);
				status = 503;
				await expect(exporter()).rejects.toThrow('SIEM export failed with status 503.');
				expect(await pending()).toBe(3);
				const failedIds = batches.at(-1)?.map((event) => event.event_id);

				status = 200;
				const retryStart = batches.length;

				expect(await exporter()).toBe(3);
				expect(batches[retryStart]?.map((event) => event.event_id)).toEqual(failedIds);
				expect(await pending()).toBe(0);

				// A BIGINT beyond Number.MAX_SAFE_INTEGER, written outside the framework writer,
				// exports as exact decimal text and does not block the rows behind it.
				await runSql((selected) =>
					selected.execute({
						text: "INSERT INTO audit_log (action, subject_type, user_id, subject_id, workspace_id) VALUES ('external.wide', 'task', 9007199254740993, 9223372036854775807, 1)",
						params: [],
					}),
				);
				for (let index = 0; index < 2; index++) {
					await native.workspace(1, (selected) =>
						writeAuditEvent(
							selected,
							{ action: 'after.wide', subjectType: 'task', subjectId: 7 },
							{ workspaceId: 1 },
						),
					);
				}

				expect(
					(await readPendingAuditLogs(runSql, 1)).map(({ user_id, subject_id }) => ({
						user_id,
						subject_id,
					})),
				).toEqual([{ user_id: '9007199254740993', subject_id: '9223372036854775807' }]);
				const wideStart = batches.length;

				expect(await exporter()).toBe(3);
				const wideEvents = batches.slice(wideStart).flat();

				expect(wideEvents.map((event) => event.action)).toEqual([
					'external.wide',
					'after.wide',
					'after.wide',
				]);
				expect(wideEvents[0]).toMatchObject({
					actor_user_id: '9007199254740993',
					subject_id: '9223372036854775807',
				});
				expect(wideEvents[1]).toMatchObject({ subject_id: 7 });
				expect(await pending()).toBe(0);

				for (let index = 0; index < 4; index++) {
					await native.workspace(1, (selected) =>
						writeAuditEvent(
							selected,
							{
								action: 'cancel.pending',
								subjectType: 'task',
							},
							{ workspaceId: 1 },
						),
					);
				}

				const cancelled = new AbortController();

				const reason = new Error('cancel audit delivery');

				onBatch = () => cancelled.abort(reason);
				await expect(exporter(cancelled.signal)).rejects.toBe(reason);
				expect(await pending()).toBe(4);
				onBatch = () => {};
				delay = 1000;
				const timeBounded = createAuditExporter({
					runSql,
					environment: { ...environment, SIEM_EXPORT_MAX_DURATION_MS: '200' },
				});

				const calls = batches.length;

				await expect(timeBounded()).rejects.toMatchObject({ name: 'TimeoutError' });
				expect(batches.length - calls).toBeLessThanOrEqual(1);
				expect(await pending()).toBe(4);
				expect(activeSql).toBe(0);
				await withAdminConnection(connection, database.url, async (selected) => {
					await selected.unsafe('DELETE FROM audit_log');

					if (!selected.begin) {
						throw new Error('Native migration transaction support is required.');
					}

					await selected.begin(async (transaction) => {
						const [before] = await transaction.unsafe<{ value: string }>(
							"SELECT current_setting('row_security') AS value",
						);

						await transaction.unsafe(refusingDrop);
						const [after] = await transaction.unsafe<{ value: string }>(
							"SELECT current_setting('row_security') AS value",
						);

						expect(after?.value).toBe(before?.value);
						for (const statement of auditLogStatements(workspaces)) {
							await transaction.unsafe(statement);
						}

						await transaction.unsafe('DROP TABLE audit_log');
					});
				});
			} catch (error) {
				failed = true;
				primary = error;
			}

			globalThis.fetch = originalFetch;
			const cleanupErrors: unknown[] = [];

			for (const cleanup of [
				() => receiver?.stop(true),
				() => observer?.close(),
				() => owner?.close(),
				() => database.drop(),
				() => operations?.drop(),
			]) {
				try {
					await cleanup();
				} catch (error) {
					cleanupErrors.push(error);
				}
			}

			if (cleanupErrors.length) {
				throw new AggregateError(
					failed ? [primary, ...cleanupErrors] : cleanupErrors,
					'Audit fixture cleanup failed.',
				);
			}

			if (failed) {
				throw primary;
			}
		},
	);
}

postgresAdminTest('an event is written whatever text its payloads hold', async () => {
	const database = await createIsolatedPostgres('audit_text');

	const native = await createNativePersistenceApplication({ main: { url: database.url } });

	try {
		await native.run(async (selected) => {
			for (const text of auditLogStatements()) {
				await selected.execute({ text, params: [] });
			}

			await writeAuditEvent(selected, {
				action: 'task.renamed',
				subjectType: 'task',
				payload: { name: 'new\0name' },
				previousPayload: { 'old\ud800key': ['old\ud800name'] },
			});
			expect(
				await selected.execute({
					text: 'SELECT payload, previous_payload FROM audit_log',
					params: [],
				}),
			).toEqual([
				{
					payload: { name: 'new\uFFFDname' },
					previous_payload: { 'old\uFFFDkey': ['old\uFFFDname'] },
				},
			]);
		});
	} finally {
		await native.close();
		await database.drop();
	}
});
