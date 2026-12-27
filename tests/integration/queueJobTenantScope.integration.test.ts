import { expect } from 'bun:test';

import { workspaceQueueIdentity } from '../../src/bootstrap/application/services';
import { activeWorkspaceMember } from '../../src/bootstrap/membershipService';
import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import { createDatabaseBindings } from '../../src/core/database/bindings';
import { Job, type JobContext } from '../../src/core/queue/index';
import { JobRegistry } from '../../src/core/queue/jobRegistry';
import { runQueueAttempt } from '../../src/core/queue/jobRunner';
import { createProductionQueue } from '../../src/core/queue/queueFactory';
import { createQueueHandoff } from '../../src/core/queue/queueHandoff';
import { createSystemQueueServices } from '../../src/core/queue/queueServices';
import { createApplication } from '../../src/core/runtime/application';
import { generatedRlsBootstrapSql } from '../../src/core/tenant/enableTenantRls';
import { runWithTenant } from '../../src/core/tenant/tenantContext';
import { postgresAdminTest } from '../helpers/infrastructure';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

type Payload = { fail?: boolean };

postgresAdminTest(
	'a tenantScope=database job sees and writes only its tenant rows, and rolls back on failure',
	async () => {
		await withPostgresProvisioningFixture(async (fixture) => {
			await fixture.admin.unsafe(
				`CREATE TABLE scoped_entries(id INTEGER PRIMARY KEY,tenant_id INTEGER NOT NULL,value INTEGER NOT NULL); INSERT INTO scoped_entries VALUES(1,1,0),(2,1,0),(3,2,0); CREATE TABLE failed_job(id SERIAL PRIMARY KEY,job_name TEXT NOT NULL,job_id TEXT,handoff TEXT,delivery_key TEXT UNIQUE,payload JSONB NOT NULL,exception TEXT NOT NULL,failed_at TIMESTAMPTZ NOT NULL)`,
			);
			await fixture.admin.unsafe(
				`CREATE TABLE users(id INTEGER PRIMARY KEY,is_active BOOLEAN NOT NULL); CREATE TABLE workspace_memberships(tenant_id INTEGER NOT NULL,user_id INTEGER NOT NULL,role TEXT NOT NULL,status TEXT NOT NULL); INSERT INTO users VALUES(10,true),(11,true); INSERT INTO workspace_memberships VALUES(1,10,'member','active'),(2,11,'member','active')`,
			);
			await fixture.admin.unsafe(generatedRlsBootstrapSql(['scoped_entries']));
			await fixture.admin.unsafe(
				`GRANT USAGE ON SCHEMA public TO ${fixture.runtimeRole}; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${fixture.runtimeRole}; GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO ${fixture.runtimeRole}`,
			);
			const url = new URL(String(process.env.MIGRATION_DATABASE_URL));

			url.pathname = `/${fixture.databases[0]}`;
			url.username = fixture.runtimeRole;
			url.password = fixture.password;
			const application = createApplication({
				providers: [],
				services: createDatabaseBindings({
					default: 'queue',
					connections: { queue: { url: url.href, max: 2 } },
				}),
			});

			await application.start();

			try {
				const handoff = createQueueHandoff({
					key: new Uint8Array(32).fill(23),
					audience: 'queue-tenant-scope',
				});

				const services = createSystemQueueServices(
					createPersistenceInvocation(application, 'queue'),
					{ handoff, resolveTenant: async (id) => ({ id, slug: `tenant-${id}` }) },
				);

				const seen: { visible: number; hasRootDatabase: boolean }[] = [];

				// A handler rechecks the dispatching user with the public membership rule.
				const members: number[][] = [];

				class Increment extends Job<Payload> {
					override readonly tenantScope = 'database' as const;
					override readonly maxAttempts = 1;

					override async handle(payload: Payload, context?: JobContext): Promise<void> {
						const tx = context?.tenantDatabase;

						if (!tx) {
							throw new Error('tenant database expected');
						}

						const [row] = await tx.execute<{ visible: number }>({
							text: 'SELECT count(*)::int AS visible FROM scoped_entries',
							params: [],
						});

						seen.push({ visible: row?.visible ?? -1, hasRootDatabase: 'database' in context });
						const passed: number[] = [];

						for (const id of [10, 11]) {
							if ((await activeWorkspaceMember()(id)) === undefined) {
								passed.push(id);
							}
						}

						members.push(passed);
						await tx.execute({ text: 'UPDATE scoped_entries SET value=value+1', params: [] });

						if (payload.fail) {
							throw new Error('fail after writing');
						}
					}
				}

				const registry = new JobRegistry();

				registry.register('increment', () => new Increment());

				const dispatch = (payload: Payload) =>
					runQueueAttempt(
						{
							name: 'increment',
							jobId: crypto.randomUUID(),
							attempts: 0,
							payload,
							handoff: handoff.seal('increment', payload, {
								actor: { kind: 'system', policy: 'fixture.tenant-scope' },
								tenant: { id: 1 },
							}),
						},
						services,
						registry,
						{ retryPolicy: { maxAttempts: 1, backoffMs: 0 } },
					);

				expect(await dispatch({})).toEqual({ kind: 'completed' });
				expect(await dispatch({ fail: true })).toMatchObject({
					kind: 'failed',
					failure: { stage: 'handler', error: { message: 'fail after writing' } },
				});

				expect(members).toEqual([[10], [10]]);
				// Tenant 1 has two rows; tenant 2's row is invisible to the scoped transaction.
				expect(seen).toEqual([
					{ visible: 2, hasRootDatabase: false },
					{ visible: 2, hasRootDatabase: false },
				]);

				const values = await fixture.admin.unsafe(
					'SELECT id, value FROM scoped_entries ORDER BY id',
				);

				// The successful attempt incremented tenant 1 only; the failed one rolled back.
				expect(values.map((row: { id: number; value: number }) => [row.id, row.value])).toEqual([
					[1, 1],
					[2, 1],
					[3, 0],
				]);

				const identity = workspaceQueueIdentity({
					APP_KEY_PREFIX: 'shop',
					TOKEN_HASH_PEPPER: 'fixture-queue-handoff-application-secret',
				});

				const queue = createProductionQueue('sync', {
					registry,
					captureIdentity: identity.capture,
					failedJobs: createSystemQueueServices(createPersistenceInvocation(application, 'queue'), {
						handoff: identity.handoff,
						resolveTenant: async (id) => ({ id, slug: 'workspace-' + id }),
					}),
				});

				try {
					const job = registry.track('increment', new Increment());

					await runWithTenant({ id: 2, slug: 'workspace-2' }, () =>
						queue.capabilities.dispatcher.dispatch(job, {}),
					);
					expect(seen.at(-1)).toEqual({ visible: 1, hasRootDatabase: false });
					const updated = await fixture.admin.unsafe(
						'SELECT value FROM scoped_entries ORDER BY id',
					);

					expect(updated.map((row: { value: number }) => row.value)).toEqual([1, 1, 1]);
				} finally {
					await queue.close();
				}
			} finally {
				await application.stop();
			}
		});
	},
);
