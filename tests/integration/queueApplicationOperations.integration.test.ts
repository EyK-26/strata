import { expect, test } from 'bun:test';
import { ok } from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQL } from 'bun';

import { CACHE_TOKEN } from '#bootstrap/config';
import { createScheduleRunOptions } from '#bootstrap/schedule';
import { createScheduleRunCommand } from '#cli/schedule';
import { ExportAuditLogsJob } from '#core/jobs/exportAuditLogsJob';
import { createQueueHandoff } from '#core/queue/queueHandoff';
import { currentTenant } from '#core/tenant/tenantContext';

import { composeDefinition } from '../../src/bootstrap/application/compose';
import { NO_AUTH } from '../../src/bootstrap/application/noAuth';
import {
	createApplicationQueueServices,
	workspaceQueueIdentity,
} from '../../src/bootstrap/application/services';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

type Environment = Readonly<Record<string, string | undefined>>;

/** A command boot of an application with row-level security and no accounts. */
function bootCommands(root: string, environment: Environment) {
	return composeDefinition({
		root,
		tenancy: environment.TENANCY_DRIVER === 'rls' ? 'rls' : 'none',
		frontend: 'api',
		auth: NO_AUTH,
		signIn: false,
		database: (env) => ({ url: env.DATABASE_URL ?? '' }),
		migrate: async () => {},
		register: { modules: [], models: [], policies: [], listeners: [], providers: [] },
	}).boot({ environment, migrate: false, mode: 'command' });
}

test('the queue application and scheduler keep operations and tenant job authority', () =>
	withIsolatedPostgres(async (database) => {
		const admin = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 20);

		const mainRole = `qapp_main_${suffix}`;

		const operationsRole = `qapp_ops_${suffix}`;

		const roles: string[] = [];

		const root = await mkdtemp(join(tmpdir(), 'strata-queue-operations-'));

		let app: Awaited<ReturnType<typeof bootCommands>> | undefined;

		try {
			const urls = new Map<string, string>();

			for (const [role, bypass] of [
				[mainRole, false],
				[operationsRole, true],
			] as const) {
				const password = crypto.randomUUID();

				await admin.unsafe(
					`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB
					NOCREATEROLE NOINHERIT ${bypass ? 'BYPASSRLS' : 'NOBYPASSRLS'}`,
				);
				roles.push(role);
				const url = new URL(database.url);

				url.username = role;
				url.password = password;
				urls.set(role, url.href);
				await admin.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
			}

			await admin.unsafe(`CREATE TABLE tenant(id INTEGER PRIMARY KEY, slug TEXT, status TEXT NOT NULL DEFAULT 'active');
				INSERT INTO tenant VALUES (1,'first'),(2,'second');
				ALTER TABLE tenant ENABLE ROW LEVEL SECURITY;
				ALTER TABLE tenant FORCE ROW LEVEL SECURITY;
				CREATE POLICY tenant_only ON tenant USING (
					id=NULLIF(current_setting('app.tenant_id',true),'')::integer);
				GRANT SELECT ON tenant TO ${mainRole},${operationsRole};
				CREATE TABLE failed_job(id BIGSERIAL PRIMARY KEY,job_name TEXT NOT NULL,job_id TEXT,
					handoff TEXT,delivery_key TEXT UNIQUE,payload JSONB NOT NULL,exception TEXT NOT NULL,
					failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
				GRANT SELECT,INSERT,DELETE ON failed_job TO ${operationsRole};
				GRANT USAGE,SELECT ON SEQUENCE failed_job_id_seq TO ${operationsRole};
				CREATE TABLE audit_reads(role TEXT,bypass TEXT);
				CREATE TABLE audit_rows(id BIGINT,user_id BIGINT,action TEXT,subject_type TEXT,
					subject_id BIGINT,payload JSONB,ip_address TEXT,user_agent TEXT,checksum TEXT,
					tenant_id INTEGER,trace_id TEXT,created_at TIMESTAMPTZ,exported_at TIMESTAMPTZ);
				CREATE FUNCTION audit_probe() RETURNS SETOF audit_rows LANGUAGE plpgsql AS $$
				BEGIN
					INSERT INTO audit_reads VALUES
						(current_user,current_setting('app.bypass_rls',true));
					RETURN QUERY SELECT * FROM audit_rows;
				END $$;
				CREATE VIEW audit_log AS SELECT * FROM audit_probe();
				GRANT SELECT ON audit_log,audit_rows TO ${operationsRole};
				GRANT INSERT ON audit_reads TO ${operationsRole};`);
			await mkdir(join(root, 'src/jobs'), { recursive: true });
			const environment = {
				APP_ENV: 'test',
				TOKEN_HASH_PEPPER: 'fixture-queue-handoff-application-secret',
				FRONTEND_MODE: 'api',
				DATABASE_URL: urls.get(mainRole),
				OPERATIONS_DATABASE_URL: urls.get(operationsRole),
				TENANCY_DRIVER: 'rls',
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				QUEUE_MAX_ATTEMPTS: '1',
				QUEUE_BACKOFF_MS: '0',
				OTEL_SDK_DISABLED: 'true',
				FEATURE_SIEM_EXPORT: 'true',
				SIEM_EXPORT_URL: 'https://siem.example.test/ingest',
				APP_KEY_PREFIX: `qapp_${suffix}`,
				STORAGE_PATH: join(root, 'storage'),
				SCHEDULER_COORDINATION: 'single-runner',
			};

			app = await bootCommands(root, environment);
			ok(app.operations);
			const operations = app.operations;

			const [identity] = await operations({ kind: 'command' }, ({ database }) =>
				database.execute<{ role: string }>({ text: 'SELECT current_user AS role', params: [] }),
			);

			expect(identity?.role).toBe(operationsRole);
			await app.invoke({ kind: 'command' }, async ({ database }) => {
				await expect(
					Promise.resolve().then(() => database.connection('operations')),
				).rejects.toThrow();
				await expect(
					database.execute({ text: 'SELECT id FROM failed_job', params: [] }),
				).rejects.toThrow();
			});
			const failure = await app.queueServices.recordFailure({
				jobName: 'operations.failure',
				jobId: 'operations-failure',
				payload: { id: 1 },
				exception: 'fixture failure',
			});

			expect((await app.queueServices.listRecent())[0]?.id).toBe(failure.id);
			expect(await app.queueServices.findFailure(failure.id)).toEqual({
				id: failure.id,
				job_name: failure.job_name,
				job_id: failure.job_id,
				failed_at: failure.failed_at,
				exception: 'fixture failure',
			});
			await app.queueServices.delete(failure.id);
			expect(await app.queueServices.listRecent()).toEqual([]);
			await app.queue.dispatch(new ExportAuditLogsJob(), {});
			const booted = app;

			await createScheduleRunCommand(() => booted.schedule(), undefined, {
				scheduler: createScheduleRunOptions(environment),
				ownerTimeoutMs: () => undefined,
			})();
			const reads = await admin<
				{ role: string; bypass: string | null }[]
			>`SELECT role,bypass FROM audit_reads`;

			expect(reads).toHaveLength(2);
			expect(reads.every((row) => row.role === operationsRole && row.bypass !== 'true')).toBe(true);

			const { queueServices } = app;

			const ordinary = { name: 'operations.ordinary', payload: {} };

			const context = { jobId: 'operations-unscoped', signal: new AbortController().signal };

			await expect(
				Promise.resolve().then(() =>
					queueServices.runAttempt(ordinary, context, async () => {
						throw new Error('Unsigned work ran.');
					}),
				),
			).rejects.toThrow('handoff');
			await app.queueServices.runAttempt(
				{
					...ordinary,
					handoff: workspaceQueueIdentity(environment).capture(ordinary.name, ordinary.payload),
				},
				{ jobId: 'operations-unscoped', signal: new AbortController().signal },
				async ({ database: selected }) => {
					ok(selected);
					const [row] = await selected.execute<{ role: string }>({
						text: 'SELECT current_user AS role',
						params: [],
					});

					expect(row?.role).toBe(mainRole);
				},
			);

			const handoff = createQueueHandoff({
				key: new Uint8Array(32).fill(7),
				audience: 'queue-operations',
			});

			// The application's queue composition, given a signed handoff and its tenant lookup.
			const services = createApplicationQueueServices(app.context.invoke, {
				handoff,
				operations,
				jobContext: {
					cache: app.context.container.resolve(CACHE_TOKEN),
					auditExport: app.auditExport,
				},
				resolveTenant: async (selected, id) => {
					const [row] = await selected.execute<{ id: number; slug: string; role: string }>({
						text: 'SELECT id,slug,current_user AS role FROM tenant WHERE id=$1',
						params: [id],
					});

					expect(row?.role).toBe(operationsRole);

					return row ? { id: row.id, slug: row.slug } : null;
				},
			});

			for (const actor of [
				{ kind: 'principal', claims: { id: 1 } } as const,
				{ kind: 'system', policy: 'fixture.tenant' } as const,
			]) {
				const name = 'operations.tenant';

				const payload = {};

				await services.runAttempt(
					{ name, payload, handoff: handoff.seal(name, payload, { actor, tenant: { id: 1 } }) },
					{ jobId: 'operations-tenant', signal: new AbortController().signal },
					async ({ database, withTenantDatabase, policy }) => {
						expect(database).toBeUndefined();
						ok(withTenantDatabase);
						ok(policy);
						expect(currentTenant()?.id).toBe(1);
						await withTenantDatabase(async (tenantSql) => {
							const [role] = await tenantSql.execute<{ role: string }>({
								text: 'SELECT current_user AS role',
								params: [],
							});

							expect(role?.role).toBe(mainRole);

							expect(
								await tenantSql.execute({
									text: 'SELECT id FROM tenant ORDER BY id',
									params: [],
								}),
							).toEqual([{ id: 1 }]);
						});
					},
				);
			}

			expect((await app.application.stop()).successful).toBe(true);
			await expect(operations({ kind: 'command' }, async () => {})).rejects.toThrow(
				'APPLICATION_NOT_READY',
			);
		} finally {
			await app?.application.stop();
			try {
				if (roles.length) {
					await admin.unsafe(`DROP OWNED BY ${roles.join(',')}`);
					await admin.unsafe(`DROP ROLE ${roles.join(',')}`);
				}
			} finally {
				await admin.close();
				await rm(root, { recursive: true, force: true });
			}
		}
	}, 'qapp_ops'));

test('queue application operations configuration fails before constructing an application', async () => {
	const environment = {
		APP_ENV: 'test',
		DATABASE_URL: 'postgres://runtime:unused@127.0.0.1:1/qapp_test',
		FRONTEND_MODE: 'api',
		TENANCY_DRIVER: 'rls',
	};

	await expect(bootCommands(tmpdir(), environment)).rejects.toThrow(
		'RLS applications require an explicit OPERATIONS_DATABASE_URL.',
	);
	await expect(
		bootCommands(tmpdir(), {
			...environment,
			TENANCY_DRIVER: 'none',
			OPERATIONS_DATABASE_URL: 'unused',
		}),
	).rejects.toThrow('OPERATIONS_DATABASE_URL is only supported by RLS applications.');
});
