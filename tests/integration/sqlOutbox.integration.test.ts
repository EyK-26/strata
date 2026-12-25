import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { createMetricsRoutes } from '@getstrata/bootstrap/metricsRoutes';
import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import { runOutboxWorkerCommand } from '@getstrata/cli/outboxWorker';
import type { ResourceSpec } from '@getstrata/core/contracts/application';
import { resourceService } from '@getstrata/core/contracts/services';
import { createServiceToken, type ServiceToken } from '@getstrata/core/contracts/token';
import { createTransactionAcquisitionMetrics } from '@getstrata/core/database/acquisitionMetrics';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import type {
	Decision,
	RawPool,
	RawTransaction,
	SqlStatement,
	Terminal,
} from '@getstrata/core/database/driverPorts';
import { createOwnedReadOnlyObservation } from '@getstrata/core/database/ownedReadOnlyObservation';
import type {
	DatabaseSession,
	TransactionOptions,
	TransactionSession,
} from '@getstrata/core/database/session';
import { DATABASE_MANAGER_TOKEN } from '@getstrata/core/database/tokens';
import {
	createOutboxMetricsCollector,
	createOutboxWorkerTransport,
	createSqlOutboxBindings,
	type DurableListener,
	type SqlOutbox,
} from '@getstrata/core/events/outbox';
import { defineJob } from '@getstrata/core/queue/job';
import { createJobFlowMigration, JobFlows } from '@getstrata/core/queue/publicQueue';
import { createApplication } from '@getstrata/core/runtime/application';
import { currentTenant } from '@getstrata/core/tenant/tenantContext';
import { SQL } from 'bun';

import { ServiceContainer } from '../../src/core/contracts/container';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { postgresDialect } from '../../src/core/database/sqlDialects';
import { snapshotQuery } from '../../src/core/events/outbox/metrics';
import { createOutboxMigration } from '../../src/core/events/outbox/migration';
import { bounded, deferred, pending } from '../fixtures/applicationOwnershipSupport';
import { sessionSql } from '../helpers/nativePersistenceApplication';
import { createOperationsRole } from '../helpers/operationsRole';
import { createOutboxTestClock } from '../helpers/outboxTestClock';
import { restoreEnvVar } from '../helpers/restoreEnv';

const adminUrl = process.env.MIGRATION_DATABASE_URL;

const restrictedUrl = process.env.RLS_TEST_DATABASE_URL ?? process.env.APP_DATABASE_URL;

const tenant = { id: 101, slug: 'outbox', metadata: { plan: 'free', region: 'eu' } };

/** Reports the tenant of the context it is called in. */
const TENANT_PROBE = createServiceToken<{ tenant(): number | null }>('fixture.outbox-tenant-probe');

/** The application container the outbox's listeners receive as `services`. */
const listenerServices = new ServiceContainer();

listenerServices.set(TENANT_PROBE, { tenant: () => currentTenant()?.id ?? null });

// Kernel execution failures retain native timeout evidence in their causal tree.
function failureErrors(error: unknown): Error[] {
	const seen = new Set<unknown>();

	const visit = (value: unknown): Error[] => {
		if (!(value instanceof Error) || seen.has(value)) {
			return [];
		}

		seen.add(value);

		return [
			value,
			...visit(value.cause),
			...(value instanceof AggregateError ? value.errors.flatMap(visit) : []),
		];
	};

	return visit(error);
}

function failureMessages(error: unknown): string {
	return failureErrors(error)
		.map((value) => value.message)
		.join('\n');
}

async function causalFailure<T>(work: Promise<T>): Promise<T> {
	try {
		return await work;
	} catch (error) {
		throw new Error(failureMessages(error), { cause: error });
	}
}

describe.skipIf(!adminUrl || !restrictedUrl)('Postgres outbox with restricted-role RLS', () => {
	const database = `outbox_${crypto.randomUUID().replaceAll('-', '')}`;

	let control: SQL;

	let admin: SQL;

	let pool: SQL;

	const nativeAdmission = { statements: 0, checkouts: 0 };

	const clock = createOutboxTestClock();

	let application: ReturnType<typeof createApplication>;

	let invoke: ReturnType<typeof createPersistenceInvocation>;

	let operationsInvoke: ReturnType<typeof createPersistenceInvocation>;

	let operations: Awaited<ReturnType<typeof createOperationsRole>>;

	const operationsSession = createServiceToken<DatabaseSession>('fixture.sql-outbox.operations');

	let outbox: SqlOutbox;

	const FlowStep = defineJob({
		name: 'effect.flow',
		dependencies: {},
		async handle({ key }: { key: string }, ctx) {
			if (!ctx.withTenantDatabase || !ctx.tenant) {
				throw new Error('Missing tenant.');
			}

			const id = ctx.tenant.id;

			await ctx.withTenantDatabase((tx) =>
				tx.execute({ text: 'INSERT INTO effects VALUES ($1,$2)', params: [key, id] }),
			);
		},
	});

	const flows = new JobFlows(() => outbox, [FlowStep]);

	let handler: DurableListener['handle'] = async () => {};

	let observeReadOnly: ReturnType<typeof createOwnedReadOnlyObservation>;

	const run = <T>(work: (selected: DatabaseSession) => T | Promise<T>) =>
		invoke({ kind: 'command' }, ({ database }) => work(database));

	const runInTransaction = <T>(
		work: (selected: TransactionSession) => T | Promise<T>,
		options?: TransactionOptions,
	) => run((database) => database.transaction(work, options));

	const runWithTenantDatabase = <T>(
		value: typeof tenant,
		work: (selected: TransactionSession) => T | Promise<T>,
	) =>
		invoke({ kind: 'command', tenant: { id: value.id } }, ({ database, policy }) =>
			policy.run(database, { kind: 'tenant', tenantId: value.id }, work),
		);

	const runWithOperations = <T>(work: (selected: TransactionSession) => T | Promise<T>) =>
		operationsInvoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'integration.operator' } },
			({ database }) => database.transaction(work),
		);

	const collect = (options: { timeoutMs?: number; sampleLimit?: number } = {}) =>
		createOutboxMetricsCollector({ observeReadOnly, ...options });

	const publish = (
		selected: TransactionSession,
		name: string,
		payload: unknown,
		options: { id?: string } = {},
	) => outbox.publish(selected, name, payload, { ...options, tenantId: tenant.id });

	// Hold the application's actual native pool, with explicit selected transactions.
	const saturate = async (transaction: typeof runInTransaction = runInTransaction) => {
		const held: { release(): void; done: Promise<void> }[] = [];

		for (let i = 0; i < 8; i++) {
			let release!: () => void;

			let admitted!: () => void;

			const ready = new Promise<void>((resolve) => {
				admitted = resolve;
			});

			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});

			const done = transaction(async (selected) => {
				await selected.execute({ text: 'SELECT 1', params: [] });
				admitted();
				await gate;
			});

			held.push({ release, done });
			await ready;
		}

		return held;
	};

	let created = false;

	let workerUrl: string;

	const migration = createOutboxMigration('outbox', { rls: true });

	beforeAll(async () => {
		if (!adminUrl || !restrictedUrl) {
			throw new Error('Dedicated test database URLs required.');
		}

		control = new SQL(postgresUrlOptions(adminUrl));
		await control.unsafe(`CREATE DATABASE ${database}`);
		created = true;
		const a = new URL(adminUrl);

		a.pathname = `/${database}`;
		const r = new URL(restrictedUrl);

		r.pathname = `/${database}`;
		workerUrl = r.toString();
		admin = new SQL(postgresUrlOptions(a.toString()));
		operations = await createOperationsRole(a.href);
		pool = new SQL({ ...postgresUrlOptions(workerUrl), max: 8 });
		const [role] = await pool.unsafe<{ role: string; rolsuper: boolean; rolbypassrls: boolean }[]>(
			'SELECT current_user AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user',
		);

		if (!role || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(role.role)) {
			throw new Error('Invalid test role.');
		}

		expect(role.rolsuper).toBe(false);
		expect(role.rolbypassrls).toBe(false);
		await migration.up(admin);
		await admin.unsafe(`GRANT SELECT, INSERT, UPDATE ON strata_outbox_event, strata_outbox_delivery TO "${role.role}";
      CREATE TABLE effects (event_id VARCHAR(64) PRIMARY KEY, tenant_id INTEGER NOT NULL);
      ALTER TABLE effects ENABLE ROW LEVEL SECURITY; ALTER TABLE effects FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_scope ON effects USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::integer);
      GRANT SELECT, INSERT ON effects TO "${role.role}";`);
		const connection = { url: workerUrl, max: 8 };

		const bindings = createSqlOutboxBindings({
			invoke: (input, work) => invoke(input, work),
			operations: {
				connection: 'operations',
				invoke: (input, work, options) => operationsInvoke(input, work, options),
			},
			connection: 'main',
			tenancy: 'rls',
			leaseMs: 300,
			resolveTenant: async () => tenant,
			services: listenerServices,
			listeners: [
				flows.listener,
				{
					name: 'effect',
					event: 'order',
					async handle(event, context) {
						const [identity] = await context.database.execute<{
							role: string;
							rolbypassrls: boolean;
						}>({
							text: 'SELECT current_user AS role,rolbypassrls FROM pg_roles WHERE rolname=current_user',
							params: [],
						});

						expect(identity).toEqual({ role: role.role, rolbypassrls: false });

						return handler(event, context);
					},
				},
			],
		});

		const databaseBindings = createDatabaseBindings({
			default: 'main',
			connections: {
				main: connection,
				operations: { url: operations.url, max: 8 },
			},
			isolated: { connection: 'operations', token: operationsSession },
			preparation: [bindings.token],
		});

		application = createApplication({
			providers: [],
			services: [...databaseBindings, ...bindings.services],
			overrides: [clock.operationsPool(databaseBindings, nativeAdmission)],
		});
		await application.start();
		invoke = createPersistenceInvocation(application, 'main');
		operationsInvoke = createPersistenceInvocation(application, operationsSession);
		const [operator] = await operationsInvoke({ kind: 'command' }, ({ database }) =>
			database.execute<{
				role: string;
				rolsuper: boolean;
				rolbypassrls: boolean;
				bypass: string | null;
			}>({
				text: "SELECT current_user AS role,rolsuper,rolbypassrls,current_setting('app.bypass_rls',true) AS bypass FROM pg_roles WHERE rolname=current_user",
				params: [],
			}),
		);

		expect(operator).toMatchObject({ role: operations.role, rolsuper: false, rolbypassrls: true });
		expect(operator?.bypass).not.toBe('true');
		await run((database) => {
			expect(() => database.connection('operations')).toThrow();
		});
		outbox = await application.run((scope) => scope.resolve(bindings.token));
		observeReadOnly = createOwnedReadOnlyObservation(application, 'operations', {
			session: operationsSession,
		});
	});
	afterAll(async () => {
		if (application) {
			expect((await application.stop()).successful).toBe(true);
		}

		await pool?.close();
		await admin?.close();

		if (created) {
			await control.unsafe(`DROP DATABASE ${database} WITH (FORCE)`);
		}

		await operations?.drop();
		await control?.close();
	});
	const make = (handle: DurableListener['handle']) => {
		handler = handle;

		return outbox;
	};

	test('job flows use only the restricted tenant execution for admission, progress, cancellation and writes', async () => {
		const flowMigration = createJobFlowMigration('flows');

		await flowMigration.up(admin);
		const [runtime] = await pool.unsafe<{ name: string }[]>('SELECT current_user AS name');

		if (!runtime || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(runtime.name)) {
			throw new Error('Missing fixture role.');
		}

		await admin.unsafe(`GRANT SELECT, INSERT, UPDATE ON strata_job_flow TO "${runtime.name}"`);
		const step = flows.step(FlowStep, { key: 'flow.clock' });

		try {
			await expect(runInTransaction((tx) => flows.chain(tx, [step]))).rejects.toThrow();
			const id = await runWithTenantDatabase(tenant, (tx) =>
				flows.unique(tx, 'same', FlowStep, { key: 'flow.clock' }),
			);

			if (!id) {
				throw new Error('Flow missing.');
			}

			const other = { ...tenant, id: 202 };

			await runWithTenantDatabase(other, async (tx) => {
				expect(await flows.status(tx, id)).toBeNull();
				expect(await flows.cancel(tx, id)).toBe(false);
				const second = await flows.chain(tx, [step], { unique: 'same' });

				if (!second) {
					throw new Error('Unexpected cross-tenant collision.');
				}

				expect(await flows.cancel(tx, second)).toBe(true);
			});
			await admin.unsafe('DELETE FROM strata_outbox_event WHERE tenant_id=202 AND name=$1', [
				flows.listener.event,
			]);
			expect(await outbox.processNext()).toBe(true);
			expect(await runWithTenantDatabase(tenant, (tx) => flows.status(tx, id))).toMatchObject({
				completed: 1,
				finished: true,
			});
			expect(
				await admin.unsafe("SELECT tenant_id FROM effects WHERE event_id='flow.clock'"),
			).toEqual([{ tenant_id: tenant.id }]);
		} finally {
			await admin.unsafe("DELETE FROM effects WHERE event_id='flow.clock'");
			await admin.unsafe('DELETE FROM strata_outbox_event WHERE name=$1', [flows.listener.event]);
			await flowMigration.down(admin, { operation: 'fresh' });
		}
	});

	test('platform observations are bounded, read-only and restore restricted-role scope', async () => {
		const collector = collect({ sampleLimit: 2 });

		try {
			const empty = await collector.collect();

			expect(empty.states.every((row) => row.count === 0)).toBe(true);
			await admin.unsafe(
				`INSERT INTO strata_outbox_event (id, name, version, tenant_id, payload, created_at, publication_token) VALUES ('metrics', 'private-name', 1, 999, 'private-payload', 1, 'private-token')`,
			);
			for (const [listener, status, available, lease] of [
				['due1', 'pending', 1, null],
				['due2', 'pending', 2, null],
				['due3', 'pending', 3, null],
				['waiting', 'pending', 9007199254740991, null],
				['expired', 'processing', 1, 1],
				['active', 'processing', 1, 9007199254740991],
				['unleased', 'processing', 1, null],
				['failed', 'failed', 1, null],
				['completed', 'completed', 1, null],
			]) {
				await admin.unsafe(
					`INSERT INTO strata_outbox_delivery (event_id, listener_name, status, max_attempts, available_at, lease_until) VALUES ('metrics', $1, $2, 3, $3, $4)`,
					[listener, status, available, lease],
				);
			}

			const snapshot = await collector.collect();

			expect(snapshot.states.find((row) => row.state === 'pending_due')).toMatchObject({
				count: 2,
				capped: true,
			});
			for (const state of [
				'pending_waiting',
				'processing_active',
				'processing_expired',
				'processing_unleased',
				'failed',
			]) {
				expect(snapshot.states.find((row) => row.state === state)).toMatchObject({
					count: 1,
					capped: false,
				});
			}

			expect(
				snapshot.states.find((row) => row.state === 'pending_due')?.actionableLatenessSeconds,
			).toBeGreaterThan(1000000);
			expect(
				snapshot.states.find((row) => row.state === 'processing_active')?.actionableLatenessSeconds,
			).toBe(null);
			const previousMetricsToken = process.env.METRICS_TOKEN;

			process.env.METRICS_TOKEN = 'outbox-metrics-fixture';
			try {
				const routes = createMetricsRoutes({
					outbox: collector,
					queue: { redisUrl: 'invalid-url', timeoutMs: 50 },
				});

				const response = await routes['/metrics'](
					new Request('http://localhost/metrics', {
						headers: { authorization: 'Bearer outbox-metrics-fixture' },
					}),
				);

				const body = await response.text();

				expect(response.status).toBe(200);
				expect(body).toContain('strata_outbox_deliveries_sample{state="pending_due"} 2');
				expect(body).toContain('strata_outbox_sample_capped{state="pending_due"} 1');
				expect(body).toContain('strata_outbox_collector_success 1');
				expect(body).toContain('strata_queue_collector_success 0');
				for (const privateValue of ['private-payload', 'private-token', 'private-name']) {
					expect(body).not.toContain(privateValue);
				}
			} finally {
				restoreEnvVar('METRICS_TOKEN', previousMetricsToken);
			}
			const base = new URL('../../src/core/', import.meta.url);

			const processSnapshots = await Promise.all(
				Array.from({ length: 3 }, async () => {
					const code = `
          import {createDatabaseBindings} from ${JSON.stringify(new URL('database/bindings.ts', base).pathname)};
          import {createApplication} from ${JSON.stringify(new URL('runtime/application.ts', base).pathname)};
          import {createOwnedReadOnlyObservation} from ${JSON.stringify(new URL('database/ownedReadOnlyObservation.ts', base).pathname)};
          import {createOutboxMetricsCollector} from ${JSON.stringify(new URL('events/outbox/index.ts', base).pathname)};
          import {createServiceToken} from '@getstrata/core/contracts/token';
          const connection={url:process.env.OUTBOX_TEST_DATABASE_URL,max:2};
          const operations={url:process.env.OUTBOX_TEST_OPERATIONS_URL,max:2};
          const token=createServiceToken("fixture.child.operations");
          const app=createApplication({providers:[],services:createDatabaseBindings({default:"main",connections:{main:connection,operations},isolated:{connection:"operations",token}})});
          await app.start();
          const collector=createOutboxMetricsCollector({sampleLimit:2,observeReadOnly:createOwnedReadOnlyObservation(app,"operations",{session:token})});
          try { console.log(JSON.stringify((await collector.collect()).states.map(({state,count,capped})=>({state,count,capped})))); }
          finally { await collector.close(); const result=await app.stop(); if(!result.successful)throw Error("Unclean observation shutdown"); }`;

					const child = Bun.spawn([process.execPath, '--no-env-file', '-e', code], {
						env: {
							...process.env,
							OUTBOX_TEST_DATABASE_URL: workerUrl,
							OUTBOX_TEST_OPERATIONS_URL: operations.url,
						},
						stdout: 'pipe',
						stderr: 'pipe',
					});

					const output = await new Response(child.stdout).text();

					expect(await child.exited).toBe(0);

					return JSON.parse(output);
				}),
			);

			expect(processSnapshots[0]).toEqual(processSnapshots[1]);
			expect(processSnapshots[1]).toEqual(processSnapshots[2]);
			expect(processSnapshots[0]).toEqual(
				snapshot.states.map(({ state, count, capped }) => ({ state, count, capped })),
			);
			expect(
				(
					await admin.unsafe<unknown[]>(
						"SELECT * FROM strata_outbox_delivery WHERE event_id='metrics'",
					)
				).length,
			).toBe(9);
			expect(
				await runInTransaction((selected) =>
					sessionSql(selected).unsafe("SELECT * FROM strata_outbox_event WHERE id='metrics'"),
				),
			).toEqual([]);
			const [settings] = await run((database) =>
				sessionSql(database).unsafe<{ timeout: string; bypass: string | null }>(
					"SELECT current_setting('statement_timeout') AS timeout, current_setting('app.bypass_rls', true) AS bypass",
				),
			);

			expect(settings?.timeout).toBe('0');
			expect(settings?.bypass === 'true').toBe(false);
			await runWithTenantDatabase(tenant, async (selected) => {
				await expect(outbox.processNext()).rejects.toThrow('outside business transactions');
				const duringBusiness = await collector.collect();

				expect(duringBusiness.states.map(({ state, count }) => ({ state, count }))).toEqual(
					snapshot.states.map(({ state, count }) => ({ state, count })),
				);
				const [retainedScope] = await selected.execute<{ tenant: string; bypass: string | null }>({
					text: "SELECT current_setting('app.tenant_id',true) AS tenant,current_setting('app.bypass_rls',true) AS bypass",
					params: [],
				});

				expect(retainedScope?.tenant).toBe('101');
				expect(retainedScope?.bypass).not.toBe('true');
			});
			await runWithOperations(async (selected) => {
				const deny = async () => {
					const before = { ...nativeAdmission };

					await expect(outbox.processNext()).rejects.toThrow('outside business transactions');
					await expect(collector.collect()).rejects.toThrow('independent transaction');
					expect(nativeAdmission).toEqual(before);
				};

				await deny();
				await selected.transaction(async (nested) => {
					await deny();
					await nested.execute({ text: 'SELECT 1', params: [] });
				});
				await deny();
			});
			const afterTransaction = await collector.collect();

			expect(afterTransaction.states.map(({ state, count }) => ({ state, count }))).toEqual(
				snapshot.states.map(({ state, count }) => ({ state, count })),
			);
		} finally {
			await collector.close();
			await admin.unsafe("DELETE FROM strata_outbox_event WHERE id='metrics'");
		}
		await expect(collector.collect()).rejects.toThrow('closed');
	});

	test('operations on RLS tables seek indexes instead of scanning completed history', async () => {
		await admin.unsafe(
			`INSERT INTO strata_outbox_event (id, name, version, tenant_id, payload, created_at, publication_token) VALUES ('metrics-plan', 'private', 1, 999, 'private', 1, 'private')`,
		);
		try {
			await admin.unsafe(`INSERT INTO strata_outbox_delivery (event_id, listener_name, status, max_attempts, available_at)
        SELECT 'metrics-plan', 'completed-' || n, 'completed', 3, n FROM generate_series(1, 20000) n`);
			await admin.unsafe(`INSERT INTO strata_outbox_delivery (event_id, listener_name, status, max_attempts, available_at)
        SELECT 'metrics-plan', 'pending-' || n, 'pending', 3, n FROM generate_series(1, 1000) n`);
			// Give both due and expiry probes a populated range to seek.
			await admin.unsafe(`INSERT INTO strata_outbox_delivery
        (event_id, listener_name, status, max_attempts, available_at, lease_until)
        SELECT 'metrics-plan', 'processing-' || n, 'processing', 3, n,
          (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint + n * 1000
        FROM generate_series(-500, 500) n`);
			await admin.unsafe('ANALYZE strata_outbox_delivery');
			const plans = await runWithOperations((selected) =>
				sessionSql(selected).unsafe<{ 'QUERY PLAN': unknown }>(
					`EXPLAIN (ANALYZE, FORMAT JSON) ${snapshotQuery}`,
					[3],
				),
			);

			const text = JSON.stringify(plans);

			expect(text).toContain('strata_outbox_due');
			expect(text).toContain('strata_outbox_expired');
			const visit = (value: unknown): void => {
				if (Array.isArray(value)) {
					for (const child of value) {
						visit(child);
					}

					return;
				}

				if (value === null || typeof value !== 'object') {
					return;
				}

				const node = value as Record<string, unknown>;

				if (node['Relation Name'] === 'strata_outbox_delivery') {
					expect(node['Node Type']).not.toBe('Seq Scan');
					expect(Number(node['Actual Rows'])).toBeLessThanOrEqual(3);
				}

				for (const child of Object.values(node)) {
					visit(child);
				}
			};

			visit(plans);
		} finally {
			await admin.unsafe("DELETE FROM strata_outbox_event WHERE id='metrics-plan'");
		}
	});

	test('a blocked SQL scrape times out, rolls back and allows recovery', async () => {
		const collector = collect({ timeoutMs: 100 });

		let unlock: (() => void) | undefined;

		let locked: (() => void) | undefined;

		const admitted = new Promise<void>((resolve) => {
			locked = resolve;
		});

		const gate = new Promise<void>((resolve) => {
			unlock = resolve;
		});

		const locking = admin.begin(async (tx) => {
			await tx.unsafe('LOCK TABLE strata_outbox_delivery IN ACCESS EXCLUSIVE MODE');
			locked?.();
			await gate;
		});

		try {
			await admitted;
			const started = performance.now();

			await expect(collector.collect()).rejects.toThrow();
			expect(performance.now() - started).toBeLessThan(1000);
		} finally {
			unlock?.();
			await locking;
			await collector.close();
		}
		const recovered = collect();

		try {
			expect((await recovered.collect()).states.every((row) => row.count === 0)).toBe(true);
		} finally {
			await recovered.close();
		}
	});

	test('pool checkout timeout does not multiply pending transactions', async () => {
		const reserved = await saturate(runWithOperations);

		const collector = collect({ timeoutMs: 50 });

		try {
			await expect(causalFailure(collector.collect())).rejects.toThrow('timed out');
			await Bun.sleep(10);
			await expect(causalFailure(collector.collect())).rejects.toThrow('timed out');
		} finally {
			for (const connection of reserved) {
				connection.release();
			}

			await Promise.all(reserved.map((connection) => connection.done));
			await collector.close();
		}
		expect(
			await runInTransaction((selected) =>
				sessionSql(selected).unsafe('SELECT * FROM strata_outbox_event'),
			),
		).toEqual([]);
	});

	test('native transaction acquisition cancellation never admits a late callback', async () => {
		const reserved = await saturate();

		let admissions = 0;

		const metrics = createTransactionAcquisitionMetrics();

		try {
			await expect(
				runInTransaction(
					async () => {
						admissions++;
					},
					{ acquisitionSignal: AbortSignal.timeout(50), acquisitionMetrics: metrics },
				),
			).rejects.toThrow();
		} finally {
			for (const connection of reserved) {
				connection.release();
			}

			await Promise.all(reserved.map((connection) => connection.done));
		}
		await Bun.sleep(20);
		expect(admissions).toBe(0);
		expect(metrics.snapshot().inflight).toBe(0);
		expect(metrics.snapshot().outcomes[2]?.count).toBe(1);
		expect(metrics.snapshot().outcomes[2]?.sumSeconds).toBeGreaterThan(0.03);
		await runInTransaction(
			async (selected) => {
				const connection = sessionSql(selected);

				const [direct] = await connection.unsafe<{ pid: number }>('SELECT pg_backend_pid() AS pid');

				const [selectedBackend] = await sessionSql(selected).unsafe<{ pid: number }>(
					'SELECT pg_backend_pid() AS pid',
				);

				expect(direct?.pid).toBe(selectedBackend?.pid);
			},
			{ acquisitionSignal: new AbortController().signal },
		);
	});

	test('native acquisition measures a saturated pool wait and keeps restricted-role tenant scopes', async () => {
		const reserved = await saturate();

		const metrics = createTransactionAcquisitionMetrics();

		const operation = invoke(
			{ kind: 'command', tenant: { id: tenant.id } },
			({ database, policy }) =>
				database.transaction(
					async (selected) => {
						const observed = metrics.snapshot();

						expect(observed.inflight).toBe(0);
						expect(observed.outcomes[0]?.count).toBe(1);
						expect(observed.outcomes[0]?.sumSeconds).toBeGreaterThan(0.025);
						await policy.run(selected, { kind: 'tenant', tenantId: tenant.id }, async (scoped) => {
							const db = sessionSql(scoped);

							const [settings] = await db.unsafe<{ bypass: string; tenant: string }>(
								"SELECT current_setting('app.bypass_rls', true) AS bypass, current_setting('app.tenant_id', true) AS tenant",
							);

							expect(settings?.tenant).toBe('101');
							expect(settings?.bypass).not.toBe('true');
							await scoped.transaction((child) => sessionSql(child).unsafe('SELECT 1'));
							await Bun.sleep(20);
						});
						expect(metrics.snapshot()).toEqual(observed);
					},
					{ acquisitionMetrics: metrics },
				),
		);

		// Invocation admission is asynchronous; wait until native acquisition starts.
		for (let i = 0; i < 100 && metrics.snapshot().inflight === 0; i++) {
			await Bun.sleep(1);
		}

		expect(metrics.snapshot().inflight).toBe(1);
		const release = setTimeout(() => {
			reserved[0]?.release();
		}, 40);

		try {
			await operation;
		} finally {
			clearTimeout(release);
			for (const connection of reserved) {
				connection.release();
			}

			await Promise.all(reserved.map((connection) => connection.done));
		}
		expect(metrics.snapshot().inflight).toBe(0);
		expect(metrics.snapshot().outcomes.map((state) => state.count)).toEqual([1, 0, 0]);
		expect(
			await runInTransaction((selected) =>
				sessionSql(selected).unsafe('SELECT * FROM strata_outbox_event'),
			),
		).toEqual([]);
	});

	test.each([
		['native transaction entry', false],
		['independent SQL failure', true],
	] as const)('stop during the first outbox claim: %s', async (_stage, failQuery) => {
		const entered = deferred();

		const resume = deferred();

		let polls = 0;

		let nativePool: RawPool | undefined;

		let ordinaryPool: RawPool | undefined;

		const bindings = createSqlOutboxBindings({
			connection: 'main',
			tenancy: 'rls',
			listeners: [{ name: 'probe', event: 'idle', async handle() {} }],
			invoke: (input, work, options) => invokeManaged(input, work, options),
			operations: {
				connection: 'operations',
				invoke: (input, work, options) => {
					if (input.actor?.kind === 'system' && input.actor.policy === 'outbox.claim') {
						polls++;
					}

					return invokeManagedOperations(input, work, options);
				},
			},
		});

		const worker = createOutboxWorkerTransport(bindings.token);

		const services = createDatabaseBindings({
			default: 'main',
			connections: {
				main: { url: workerUrl },
				operations: { url: operations.url, max: 8 },
			},
			isolated: { connection: 'operations', token: operationsSession },
			preparation: [bindings.token],
		});

		const pool = services.find(
			(service) =>
				service.kind === 'resource' && service.token.name === 'core.database.pool.operations',
		);

		if (pool?.kind !== 'resource') {
			throw new Error('Outbox claim requires a native pool.');
		}

		const managed = createApplication({
			providers: [
				{
					name: 'capture.ordinary.pool',
					setup(scope) {
						ordinaryPool = scope.resolve(DATABASE_MANAGER_TOKEN).connection('main');
					},
				},
			],
			services: [...services, ...bindings.services],
			transports: [worker.transport],
			overrides: [
				resourceService(pool.token as ServiceToken<RawPool>, {
					lifetime: 'application',
					dependencies: pool.dependencies,
					create: (...dependencies) => {
						const resource = pool.create(...(dependencies as never[])) as ResourceSpec<RawPool>;

						return {
							...resource,
							async open(signal) {
								const opened = await resource.open(signal);

								if (!opened.ok) {
									return opened;
								}

								const raw = opened.value;

								nativePool = raw;

								return {
									ok: true,
									value: {
										dialect: raw.dialect,
										capabilities: raw.capabilities,
										execute: (statement) => raw.execute(statement),
										close: () => raw.close(),
										async checkout(options) {
											const acquired = await raw.checkout(options);

											if (!acquired.ok) {
												return acquired;
											}

											const pin = acquired.value;

											return {
												ok: true,
												value: {
													begin: (work) =>
														pin.begin(async (tx) => {
															if (!failQuery) {
																entered.resolve();
																await resume.promise;

																return work(tx);
															}

															return work({
																async execute<R>(statement: SqlStatement) {
																	if (!statement.text.includes(' AS now_ms')) {
																		return tx.execute<R>(statement);
																	}

																	entered.resolve();
																	await resume.promise;

																	return tx.execute<R>({ text: 'SELECT 1 / 0', params: [] });
																},
																savepoint: (nested) => tx.savepoint(nested),
															});
														}),
													release: () => pin.release(),
													discard: () => pin.discard(),
												},
											};
										},
									},
								};
							},
						};
					},
				}),
			],
		});

		const invokeManaged = createPersistenceInvocation(managed, 'main');

		const invokeManagedOperations = createPersistenceInvocation(managed, operationsSession);

		try {
			await managed.start();
			const running = worker.start();

			await bounded(entered.promise, 'native outbox claim transaction');
			const stopping = managed.stop({ reason: 'OUTBOX_SHUTDOWN' });

			await pending(stopping);
			resume.resolve();

			if (failQuery) {
				await expect(causalFailure(running)).rejects.toThrow('division by zero');
			} else {
				await expect(running).resolves.toBeUndefined();
				await expect(worker.completion).resolves.toBeUndefined();
			}

			expect((await stopping).successful).toBe(!failQuery);
			expect(polls).toBe(1);
		} finally {
			resume.resolve();

			if (!(await managed.stop()).successful) {
				await nativePool?.close();
				await ordinaryPool?.close();
			}
		}
	});

	test('managed configured worker preserves tenant extensions and restricted-role RLS', async () => {
		const id = 'managed-configured';

		let observed: unknown;

		let managed!: ReturnType<typeof createApplication>;

		const bindings = createSqlOutboxBindings({
			connection: 'main',
			tenancy: 'rls',
			leaseMs: 300,
			invoke: (input, work) => createPersistenceInvocation(managed, 'main')(input, work),
			operations: {
				connection: 'operations',
				invoke: (input, work, options) =>
					createPersistenceInvocation(managed, operationsSession)(input, work, options),
			},
			resolveTenant: async () => tenant,
			listeners: [
				{
					name: 'effect',
					event: 'order',
					async handle(event, { database }) {
						const db = sessionSql(database);

						observed = currentTenant();
						const [scope] = await db.unsafe<{ tenant_id: string }>(
							"SELECT current_setting('app.tenant_id') AS tenant_id",
						);

						expect(scope?.tenant_id).toBe('101');
						await db.unsafe('INSERT INTO effects VALUES ($1, $2)', [event.id, 101]);
					},
				},
			],
		});

		const worker = createOutboxWorkerTransport(bindings.token);

		managed = createApplication({
			providers: [],
			services: [
				...createDatabaseBindings({
					default: 'main',
					connections: {
						main: { url: workerUrl, max: 8 },
						operations: { url: operations.url, max: 8 },
					},
					isolated: { connection: 'operations', token: operationsSession },
					preparation: [bindings.token],
				}),
				...bindings.services,
			],
			transports: [worker.transport],
		});
		await managed.start();
		const publisher = make(async () => {});

		await runWithTenantDatabase(tenant, (selected) =>
			publisher.publish(selected, 'order', {}, { id, tenantId: tenant.id }),
		);
		const running = runOutboxWorkerCommand({
			boot: () => ({ application: managed, outboxWorker: worker }),
		});

		try {
			const start = Date.now();

			for (;;) {
				const [delivery] = await admin.unsafe<{ status: string }[]>(
					'SELECT status FROM strata_outbox_delivery WHERE event_id=$1',
					[id],
				);

				if (delivery?.status === 'completed') {
					break;
				}

				if (Date.now() - start > 2000) {
					throw new Error('Managed delivery did not complete');
				}

				await Bun.sleep(10);
			}

			expect(observed).toEqual(tenant);
			expect(await pool.unsafe('SELECT * FROM effects WHERE event_id=$1', [id])).toEqual([]);
			await runWithTenantDatabase(tenant, async (selected) => {
				const db = sessionSql(selected);

				expect(await db.unsafe('SELECT * FROM effects WHERE event_id=$1', [id])).toEqual([
					{ event_id: id, tenant_id: 101 },
				]);
			});
		} finally {
			await worker.stop();
			await running;
			await admin.unsafe('DELETE FROM effects WHERE event_id=$1', [id]);
			await admin.unsafe('DELETE FROM strata_outbox_event WHERE id=$1', [id]);
		}
	});

	test('tenant publication rolls back atomically and delivery runs with captured RLS scope', async () => {
		const outbox = make(async (event, { database, services }) => {
			const db = sessionSql(database);

			expect(currentTenant()?.id).toBe(tenant.id);
			// Application services resolve inside the delivery's tenant context.
			expect(services.resolve(TENANT_PROBE).tenant()).toBe(tenant.id);
			expect(services.has(DATABASE_MANAGER_TOKEN)).toBe(false);
			const [settings] = await db.unsafe<{ bypass: string; tenant: string }>(
				"SELECT current_setting('app.bypass_rls', true) AS bypass, current_setting('app.tenant_id', true) AS tenant",
			);

			expect(settings?.tenant).toBe('101');
			expect(settings?.bypass).not.toBe('true');
			await db.unsafe('INSERT INTO effects VALUES ($1, $2) ON CONFLICT DO NOTHING', [
				event.id,
				tenant.id,
			]);
			expect(await db.unsafe('SELECT * FROM effects WHERE tenant_id <> $1', [tenant.id])).toEqual(
				[],
			);
		});

		await expect(
			runWithTenantDatabase(tenant, async (selected) => {
				await publish(selected, 'order', 1, { id: 'rolled-back' });
				throw new Error('rollback');
			}),
		).rejects.toThrow('rollback');
		expect(Array.from(await admin.unsafe<unknown[]>('SELECT * FROM strata_outbox_event'))).toEqual(
			[],
		);
		await runWithTenantDatabase(tenant, (selected) =>
			publish(selected, 'order', 1, { id: 'committed' }),
		);
		expect(Array.from(await admin.unsafe<unknown[]>('SELECT * FROM effects'))).toEqual([]);
		// Anonymous/current-tenant RLS cannot inspect another tenant's delivery.
		expect(
			await runInTransaction((selected) =>
				sessionSql(selected).unsafe('SELECT * FROM strata_outbox_event'),
			),
		).toEqual([]);
		expect(await clock.hold(admin, () => outbox.processNext())).toBe(true);
		expect(Array.from(await admin.unsafe<unknown[]>('SELECT * FROM effects'))).toEqual([
			{ event_id: 'committed', tenant_id: 101 },
		]);
		expect(
			await runWithOperations((selected) => outbox.getDelivery(selected, 'committed', 'effect')),
		).toMatchObject({ status: 'completed', attempts: 1 });
	});
	test('public delivery inspection retains caller RLS and native operations access', async () => {
		const outbox = make(async () => {});

		const id = 'inspection-private';

		try {
			await runWithTenantDatabase(tenant, (selected) =>
				publish(selected, 'order', { secret: 'not-in-snapshot' }, { id }),
			);
			expect(
				await runWithTenantDatabase(tenant, (selected) =>
					outbox.getDelivery(selected, id, 'effect'),
				),
			).toEqual({
				status: 'pending',
				attempts: 0,
				maxAttempts: 5,
			});
			expect(
				await runWithTenantDatabase({ ...tenant, id: 102 }, (selected) =>
					outbox.getDelivery(selected, id, 'effect'),
				),
			).toBeNull();
			expect(
				await runInTransaction((selected) => outbox.getDelivery(selected, id, 'effect')),
			).toBeNull();
			expect(
				await runWithOperations((selected) => outbox.getDelivery(selected, id, 'effect')),
			).toEqual({
				status: 'pending',
				attempts: 0,
				maxAttempts: 5,
			});
			await runWithTenantDatabase(tenant, async (selected) => {
				const db = sessionSql(selected);

				await outbox.getDelivery(selected, id, 'effect');
				const [settings] = await db.unsafe<{ bypass: string }>(
					"SELECT current_setting('app.bypass_rls', true) AS bypass",
				);

				expect(settings?.bypass).not.toBe('true');
			});
		} finally {
			await admin.unsafe('DELETE FROM strata_outbox_event WHERE id=$1', [id]);
		}
	});
	test('three workers claim independently; listener retry rolls back its tenant writes', async () => {
		const outbox = make(async (event, { database }) => {
			const db = sessionSql(database);

			await db.unsafe('INSERT INTO effects VALUES ($1, $2)', [event.id, tenant.id]);

			if (event.id === 'retry') {
				throw new Error('redacted');
			}
		});

		for (const id of ['parallel-1', 'parallel-2', 'retry']) {
			await runWithTenantDatabase(tenant, (selected) => publish(selected, 'order', 1, { id }));
		}

		const claims = await clock.hold(admin, () =>
			Promise.all([outbox.processNext(), outbox.processNext(), outbox.processNext()]),
		);

		expect(claims).toEqual([true, true, true]);
		expect((await admin.unsafe<unknown[]>('SELECT * FROM effects ORDER BY event_id')).length).toBe(
			3,
		);
		expect(
			Array.from(await admin.unsafe<unknown[]>("SELECT * FROM effects WHERE event_id='retry'")),
		).toEqual([]);
		expect(
			Array.from(
				await admin.unsafe(`SELECT event_id, status, attempts FROM strata_outbox_delivery
					WHERE event_id IN ('parallel-1', 'parallel-2', 'retry') ORDER BY event_id`),
			),
		).toEqual([
			{ event_id: 'parallel-1', status: 'completed', attempts: 1 },
			{ event_id: 'parallel-2', status: 'completed', attempts: 1 },
			{ event_id: 'retry', status: 'pending', attempts: 1 },
		]);
		await admin.unsafe(
			"UPDATE strata_outbox_delivery SET status='completed' WHERE event_id='retry'",
		);
	});
	test('process death after an external effect before acknowledgement recovers the same event', async () => {
		const outbox = make(async (event) => {
			await admin.unsafe('INSERT INTO effects VALUES ($1, $2) ON CONFLICT DO NOTHING', [
				event.id,
				tenant.id,
			]);
		});

		await runWithTenantDatabase(tenant, (selected) =>
			publish(selected, 'order', { value: 7 }, { id: 'crash' }),
		);
		const proc = Bun.spawn(
			[process.execPath, '--no-env-file', 'tests/fixtures/outboxCrashWorker.ts'],
			{
				env: {
					...process.env,
					OUTBOX_TEST_DATABASE_URL: workerUrl,
					OUTBOX_TEST_OPERATIONS_DATABASE_URL: operations.url,
					OUTBOX_TEST_ADMIN_URL: adminUrl
						? (() => {
								const u = new URL(adminUrl);

								u.pathname = `/${database}`;

								return u.toString();
							})()
						: '',
				},
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);

		try {
			const reader = proc.stdout.getReader();

			const waitForEffect = async () => {
				const decoder = new TextDecoder();

				let output = '';

				while (!output.includes('EXTERNAL_EFFECT_COMMITTED')) {
					const chunk = await reader.read();

					if (chunk.done) {
						throw new Error('Worker exited before committing its external effect.');
					}

					output += decoder.decode(chunk.value, { stream: true });
				}
			};

			try {
				await bounded(waitForEffect(), 'Worker committing its external effect', 5_000);
			} finally {
				reader.releaseLock();
			}
			proc.kill('SIGKILL');
			await proc.exited;
			expect(
				Array.from(
					await admin.unsafe<{ event_id: string; tenant_id: number }[]>(
						"SELECT event_id, tenant_id FROM effects WHERE event_id='crash'",
					),
				),
			).toEqual([{ event_id: 'crash', tenant_id: tenant.id }]);
			const [interrupted] = await admin.unsafe<{ status: string; attempts: number }[]>(
				"SELECT status, attempts FROM strata_outbox_delivery WHERE event_id='crash'",
			);

			expect(interrupted).toEqual({ status: 'processing', attempts: 1 });
			// The child could renew until it died, so use the deadline it left in PostgreSQL.
			await admin.unsafe(`SELECT pg_sleep(GREATEST(0, lease_until -
				${postgresDialect.epochMillisecondsExpression()} + 1) / 1000.0)
				FROM strata_outbox_delivery WHERE event_id = 'crash'`);
			expect(await clock.hold(admin, () => outbox.processNext())).toBe(true);
			const [row] = await admin.unsafe<{ status: string; attempts: number }[]>(
				"SELECT status, attempts FROM strata_outbox_delivery WHERE event_id='crash'",
			);

			expect(row).toEqual({ status: 'completed', attempts: 2 });
			expect(
				(await admin.unsafe<unknown[]>("SELECT * FROM effects WHERE event_id='crash'")).length,
			).toBe(1);
		} finally {
			proc.kill('SIGKILL');
			await proc.exited;
		}
		await migration.down(admin);
	}, 10_000);
});

for (const boundary of ['drain', 'failure', 'expired lease', 'shutdown deadline'] as const) {
	test.skipIf(!adminUrl || !restrictedUrl)(
		`native admitted outbox finish during application stop: ${boundary}`,
		async () => {
			if (!adminUrl || !restrictedUrl) {
				throw new Error('Dedicated PostgreSQL credentials required.');
			}

			const fault = boundary === 'failure';

			const expires = boundary === 'expired lease';

			const timesOut = boundary === 'shutdown deadline';

			const updateGate = 741232;

			const name = `finish_${crypto.randomUUID().replaceAll('-', '')}`;

			const control = new SQL(postgresUrlOptions(adminUrl));

			let admin: SQL | undefined;

			let application: ReturnType<typeof createApplication> | undefined;

			let originalPool: RawPool | undefined;

			let ordinaryPool: RawPool | undefined;

			let operations: Awaited<ReturnType<typeof createOperationsRole>> | undefined;

			const operationsSession = createServiceToken<DatabaseSession>('fixture.finish.operations');

			let poolCloses = 0;

			let operatorCloses = 0;

			let created = false;

			let removed = false;

			let running: Promise<{ ok: true } | { ok: false; error: unknown }> | undefined;

			let completion: typeof running;

			let stopping: ReturnType<ReturnType<typeof createApplication>['stop']> | undefined;

			let locking: Promise<unknown> | undefined;

			const entered = deferred();

			const releaseListener = deferred();

			const locked = deferred<number>();

			const releaseLock = deferred();

			const marker = 'OUTBOX_FINISH_NATIVE_SENTINEL';

			const eventId = 'a-admitted-finish';

			const successorId = 'z-unadmitted-successor';

			const observations: Record<string, unknown> = { boundary };

			const finishTerminals: Terminal<unknown>[] = [];

			const finishSql: Array<{ ok: boolean; error?: unknown }> = [];

			const finishReads: string[] = [];

			const finishDisposals: Array<{ operation: string; ok: boolean }> = [];

			const errors: unknown[] = [];

			const startedAt = performance.now();

			try {
				await control.unsafe(`CREATE DATABASE ${name}`);
				created = true;
				const ownerUrl = new URL(adminUrl);

				ownerUrl.pathname = `/${name}`;
				const runtimeUrl = new URL(restrictedUrl);

				runtimeUrl.pathname = `/${name}`;
				admin = new SQL(postgresUrlOptions(ownerUrl.toString()));
				operations = await createOperationsRole(ownerUrl.href);
				const operationsRole = operations.role;

				const bindings = createSqlOutboxBindings({
					connection: 'main',
					tenancy: 'rls',
					leaseMs: expires ? 1_500 : 60_000,
					invoke: (...args) => {
						if (!application) {
							throw new Error('Missing original application.');
						}

						return createPersistenceInvocation(application, 'main')(...args);
					},
					operations: {
						connection: 'operations',
						invoke: (...args) => {
							if (!application) {
								throw new Error('Missing operations application.');
							}

							return createPersistenceInvocation(application, operationsSession)(...args);
						},
					},
					resolveTenant: async () => tenant,
					listeners: [
						{
							name: 'finish-proof',
							event: 'finish.created',
							async handle(event, { database }) {
								expect(event.id).toBe(eventId);
								await database.execute({ text: 'SELECT 1', params: [] });
								entered.resolve();
								await releaseListener.promise;
							},
						},
					],
				});

				const worker = createOutboxWorkerTransport(bindings.token, { pollMs: 10 });

				const database = createDatabaseBindings({
					default: 'main',
					connections: {
						main: { url: runtimeUrl.toString(), max: 3 },
						operations: { url: operations.url, max: 3 },
					},
					isolated: { connection: 'operations', token: operationsSession },
					preparation: [bindings.token],
				});

				const pool = database.find(
					(declaration) =>
						declaration.kind === 'resource' &&
						declaration.token.name === 'core.database.pool.operations',
				);

				if (pool?.kind !== 'resource') {
					throw new Error('Missing original native pool resource.');
				}

				application = createApplication({
					providers: [
						{
							name: 'capture.ordinary.pool',
							setup(scope) {
								ordinaryPool = scope.resolve(DATABASE_MANAGER_TOKEN).connection('main');
							},
						},
					],
					shutdownTimeoutMs: timesOut ? 1_000 : undefined,
					services: [...database, ...bindings.services],
					transports: [worker.transport],
					overrides: [
						resourceService(pool.token as ServiceToken<RawPool>, {
							lifetime: 'application',
							dependencies: pool.dependencies,
							create: (...dependencies) => {
								const descriptor = pool.create(
									...(dependencies as never[]),
								) as ResourceSpec<RawPool>;

								return {
									...descriptor,
									async open(signal) {
										const opened = await descriptor.open(signal);

										if (!opened.ok) {
											return opened;
										}

										const native = opened.value;

										originalPool = native;

										return {
											ok: true as const,
											value: {
												dialect: native.dialect,
												capabilities: native.capabilities,
												execute: native.execute.bind(native),
												close: native.close.bind(native),
												async checkout(options) {
													const acquired = await native.checkout(options);

													if (!acquired.ok) {
														return acquired;
													}

													const pin = acquired.value;

													let finishing = false;

													const observe = (transaction: RawTransaction): RawTransaction => ({
														async execute<Row>(statement: SqlStatement) {
															const isFinish =
																statement.text.startsWith(
																	'UPDATE strata_outbox_delivery SET status =',
																) && statement.text.includes('completed_at');

															const locksLease =
																statement.text.includes(
																	'SELECT lease_until FROM strata_outbox_delivery',
																) && statement.text.includes('AND attempts =');

															if (
																locksLease ||
																(finishing && statement.text.includes('AS now_ms'))
															) {
																finishReads.push(statement.text);
															}

															if (isFinish || locksLease) {
																finishing = true;
															}

															try {
																const rows = await transaction.execute<Row>(statement);

																if (isFinish) {
																	finishSql.push({ ok: true });
																}

																return rows;
															} catch (error) {
																if (isFinish) {
																	finishSql.push({ ok: false, error });
																}

																throw error;
															}
														},
														savepoint: (work) =>
															transaction.savepoint((child) => work(observe(child))),
													});

													return {
														ok: true as const,
														value: {
															async begin<R>(
																work: (transaction: RawTransaction) => Promise<Decision<R>>,
															) {
																const terminal = await pin.begin<R>((transaction) =>
																	work(observe(transaction)),
																);

																if (finishing) {
																	finishTerminals.push(terminal);
																}

																return terminal;
															},
															async release() {
																const ack = await pin.release();

																if (finishing) {
																	finishDisposals.push({ operation: 'release', ok: ack.ok });
																}

																return ack;
															},
															async discard() {
																const ack = await pin.discard();

																if (finishing) {
																	finishDisposals.push({ operation: 'discard', ok: ack.ok });
																}

																return ack;
															},
														},
													};
												},
											} satisfies RawPool,
										};
									},
									async close(native, context) {
										poolCloses++;
										await descriptor.close?.(native, context);
									},
								};
							},
						}),
					],
				});
				await application.start();
				const invoke = createPersistenceInvocation(application, 'main');

				const [role] = await invoke({ kind: 'command' }, ({ database }) =>
					database.execute<{
						role: string;
						rolsuper: boolean;
						rolbypassrls: boolean;
					}>({
						text: 'SELECT current_user AS role,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
						params: [],
					}),
				);

				if (!role || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(role.role)) {
					throw new Error('Invalid runtime role.');
				}

				expect(role.rolsuper).toBe(false);
				expect(role.rolbypassrls).toBe(false);
				await createOutboxMigration('finish-proof', { rls: true }).up(admin);
				await admin.unsafe(
					`GRANT SELECT,INSERT,UPDATE ON strata_outbox_event,strata_outbox_delivery TO "${role.role}"`,
				);

				if (!expires) {
					await admin.unsafe(`CREATE FUNCTION hold_finish() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.status='completed' AND NEW.event_id='${eventId}' THEN
          PERFORM pg_advisory_xact_lock(${updateGate});
          ${fault ? `RAISE EXCEPTION '${marker}' USING ERRCODE='P0001';` : ''}
        END IF; RETURN NEW; END $$;
        CREATE TRIGGER hold_finish BEFORE UPDATE ON strata_outbox_delivery FOR EACH ROW EXECUTE FUNCTION hold_finish()`);
				}

				const outbox = await application.run((scope) => scope.resolve(bindings.token));

				for (const id of [eventId, successorId]) {
					await invoke({ kind: 'command', tenant: { id: tenant.id } }, ({ database, policy }) =>
						policy.run(database, { kind: 'tenant', tenantId: tenant.id }, (selected) =>
							outbox.publish(selected, 'finish.created', {}, { tenantId: tenant.id, id }),
						),
					);
				}

				const observe = (work: Promise<void>) =>
					work.then(
						() => ({ ok: true as const }),
						(error: unknown) => ({ ok: false as const, error }),
					);

				running = observe(worker.start());
				completion = observe(worker.completion);
				await bounded(entered.promise, 'actual native listener entry', 3000);
				expect(
					await invoke({ kind: 'command', tenant: { id: tenant.id } }, ({ database, policy }) =>
						policy.run(database, { kind: 'tenant', tenantId: tenant.id }, (selected) =>
							outbox.getDelivery(selected, eventId, 'finish-proof'),
						),
					),
				).toEqual({ status: 'processing', attempts: 1, maxAttempts: 5 });
				const inspection = admin;

				locking = inspection.begin(async (transaction) => {
					if (expires) {
						const rows = await transaction.unsafe(
							'SELECT event_id FROM strata_outbox_delivery WHERE event_id=$1 FOR UPDATE',
							[eventId],
						);

						expect(rows).toHaveLength(1);
					} else {
						await transaction.unsafe('SELECT pg_advisory_xact_lock($1)', [updateGate]);
					}

					const [row] = await transaction.unsafe<{ pid: number }[]>(
						'SELECT pg_backend_pid() AS pid',
					);

					if (!row) {
						throw new Error('Missing native blocker identity.');
					}

					locked.resolve(row.pid);
					await releaseLock.promise;
				});
				const holderPid = await bounded(locked.promise, 'actual admin row lock', 3000);

				releaseListener.resolve();
				type Blocked = {
					pid: number;
					datname: string;
					usename: string;
					wait_event_type: string;
					query: string;
					blockers: number[];
				};

				let blocked: Blocked | undefined;

				const deadline = performance.now() + 3000;

				while (!blocked && performance.now() < deadline) {
					const rows = await inspection.unsafe<Blocked[]>(
						"SELECT pid,datname,usename,wait_event_type,query,pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE datname=$1 AND usename=$2 AND state='active' AND wait_event_type='Lock' AND query LIKE $3",
						[
							name,
							operationsRole,
							expires
								? '%SELECT lease_until FROM strata_outbox_delivery%AND attempts =%FOR UPDATE%'
								: 'UPDATE strata_outbox_delivery SET status =%completed_at%',
						],
					);

					blocked = rows.find((row) => row.blockers.includes(holderPid));

					if (!blocked) {
						await Bun.sleep(5);
					}
				}

				expect(blocked).toBeDefined();

				if (!blocked) {
					throw new Error('The native completion transaction did not reach its lock barrier.');
				}

				expect(blocked.pid).not.toBe(holderPid);
				expect(blocked.datname).toBe(name);
				expect(blocked.usename).toBe(operationsRole);
				expect(blocked.wait_event_type).toBe('Lock');
				expect(blocked.query).toContain('lease_token');
				observations.admission = {
					...blocked,
					holderPid,
					elapsedMs: performance.now() - startedAt,
				};
				const stopAt = performance.now();

				stopping = application.stop();
				await pending(stopping);
				await pending(running);
				await pending(completion);
				expect(poolCloses).toBe(0);
				const [stillBlocked] = await inspection.unsafe<
					{ pid: number; wait_event_type: string; blockers: number[] }[]
				>(
					'SELECT pid,wait_event_type,pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE pid=$1 AND datname=$2 AND usename=$3',
					[blocked.pid, name, operationsRole],
				);

				expect(stillBlocked?.wait_event_type).toBe('Lock');
				expect(stillBlocked?.blockers).toContain(holderPid);
				await pending(stopping);
				await pending(running);
				await pending(completion);
				expect(poolCloses).toBe(0);
				await expect(invoke({ kind: 'command' }, async () => {})).rejects.toThrow();
				expect(
					(
						await inspection.unsafe<{ status: string; attempts: number }[]>(
							'SELECT status,attempts FROM strata_outbox_delivery WHERE event_id=$1',
							[successorId],
						)
					)[0],
				).toEqual({ status: 'pending', attempts: 0 });

				if (expires) {
					await bounded(
						(async () => {
							const expiryDeadline = performance.now() + 4_000;

							while (performance.now() < expiryDeadline) {
								const [lease] = await inspection.unsafe<{ expired: boolean }[]>(
									'SELECT lease_until <= (EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint AS expired FROM strata_outbox_delivery WHERE event_id=$1',
									[eventId],
								);

								if (lease?.expired) {
									return;
								}

								await Bun.sleep(20);
							}

							throw new Error('The native delivery lease did not expire.');
						})(),
						'native lease expiry',
						4000,
					);
				}

				if (timesOut) {
					const deadlineResult = await bounded(stopping, 'native completion shutdown deadline');

					expect(deadlineResult.timedOut).toBe(true);
					expect(deadlineResult.successful).toBe(false);
					expect(poolCloses).toBe(0);
					await pending(completion);
				}

				releaseLock.resolve();
				await bounded(locking, 'native lock transaction release', 3000);
				const stopped = await bounded(
					stopping,
					'application stop after admitted finish settles',
					5000,
				);

				const outcome = await bounded(running, 'worker actual native finish settlement', 3000);

				const completed = await bounded(
					completion,
					'worker completion native finish settlement',
					3000,
				);

				const [delivery] = await inspection.unsafe<
					{ status: string; attempts: number; completed_at: string | number | null }[]
				>('SELECT status,attempts,completed_at FROM strata_outbox_delivery WHERE event_id=$1', [
					eventId,
				]);

				observations.settlement = {
					elapsedMs: performance.now() - stopAt,
					successful: stopped.successful,
					retained: stopped.snapshot.retainedResources,
					worker: outcome.ok,
					completion: completed.ok,
					errors: stopped.snapshot.errors.map((entry) => failureMessages(entry.error)),
					delivery,
					poolCloses,
				};
				expect(finishTerminals).toHaveLength(1);
				const rolledBack = fault || timesOut;

				expect(finishTerminals[0]?.data).toBe(rolledBack ? 'rolled-back' : 'committed');
				expect(finishTerminals[0]?.nativeState).toBe('idle');
				expect(
					finishTerminals[0]?.phases.some(
						(phase) =>
							phase.phase === (rolledBack ? 'rollback' : 'commit') &&
							phase.acknowledgement === 'confirmed-reply',
					),
				).toBe(true);
				expect(finishDisposals).toEqual([{ operation: 'release', ok: true }]);
				expect(finishReads).toHaveLength(1);
				expect(finishSql).toHaveLength(expires ? 0 : 1);
				observations.native = {
					terminals: finishTerminals.map((terminal) => ({
						data: terminal.data,
						nativeState: terminal.nativeState,
						phases: terminal.phases.map((phase) => ({
							phase: phase.phase,
							acknowledgement: phase.acknowledgement,
						})),
					})),
					sql: finishSql.map((result) => ({
						ok: result.ok,
						errors: result.error ? failureMessages(result.error) : '',
					})),
					disposals: finishDisposals,
				};

				if (fault) {
					expect(outcome.ok).toBe(false);
					expect(completed.ok).toBe(false);

					if (outcome.ok || completed.ok) {
						throw new Error('Independent native finish failure was normalized by stop.');
					}

					expect(finishSql[0]?.ok).toBe(false);
					const nativeFailure = failureErrors(finishSql[0]?.error).find(
						(error) =>
							error.message === marker && (error as Error & { errno?: string }).errno === 'P0001',
					);

					expect(nativeFailure).toBeDefined();

					if (!nativeFailure) {
						throw new Error('Missing actual native trigger failure.');
					}

					expect(failureErrors(outcome.error)).toContain(nativeFailure);
					expect(failureErrors(completed.error)).toContain(nativeFailure);
					expect(
						stopped.snapshot.errors.some((entry) =>
							failureErrors(entry.error).includes(nativeFailure),
						),
					).toBe(true);
					expect(stopped.successful).toBe(false);
					expect(
						stopped.snapshot.errors.some((entry) => failureMessages(entry.error).includes(marker)),
					).toBe(true);
					expect(stopped.snapshot.retainedResources.length).toBeGreaterThan(0);
					expect(poolCloses).toBe(0);
					expect(delivery).toEqual({ status: 'processing', attempts: 1, completed_at: null });
				} else if (timesOut) {
					expect(stopped.timedOut).toBe(true);
					expect(delivery).toEqual({ status: 'processing', attempts: 1, completed_at: null });
				} else {
					expect(outcome.ok).toBe(true);
					expect(completed.ok).toBe(true);
					expect(stopped.successful).toBe(true);
					expect(stopped.snapshot.retainedResources).toEqual([]);
					expect(poolCloses).toBe(1);

					if (expires) {
						expect(delivery).toEqual({ status: 'processing', attempts: 1, completed_at: null });
					} else {
						expect(finishSql[0]?.ok).toBe(true);
						expect(delivery).toMatchObject({ status: 'completed', attempts: 1 });
						const completedAt = Number(delivery?.completed_at);

						expect(Number.isSafeInteger(completedAt)).toBe(true);
						expect(completedAt).toBeGreaterThan(0);
					}
				}

				expect(
					(
						await inspection.unsafe<{ status: string; attempts: number }[]>(
							'SELECT status,attempts FROM strata_outbox_delivery WHERE event_id=$1',
							[successorId],
						)
					)[0],
				).toEqual({ status: 'pending', attempts: 0 });
			} catch (error) {
				errors.push(error);
			} finally {
				releaseListener.resolve();
				releaseLock.resolve();
				try {
					if (locking) {
						await bounded(locking, 'fixture lock cleanup', 5000);
					}
				} catch (error) {
					errors.push(error);
				}
				try {
					if (application) {
						await bounded(application.stop(), 'fixture application cleanup', 5000);
					}

					await Promise.all([running, completion]);

					if (originalPool && poolCloses === 0) {
						await originalPool.close();
						operatorCloses++;
						await ordinaryPool?.close();
					}
				} catch (error) {
					errors.push(error);
				}
				try {
					await admin?.close();
				} catch (error) {
					errors.push(error);
				}
				try {
					if (created) {
						await control.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
						expect(
							await control.unsafe('SELECT datname FROM pg_database WHERE datname=$1', [name]),
						).toHaveLength(0);
						removed = true;
					}
				} catch (error) {
					errors.push(error);
				}
				try {
					await operations?.drop();
					await control.close();
				} catch (error) {
					errors.push(error);
				}
				console.log(
					'[native-finish-proof]',
					JSON.stringify({
						...observations,
						poolCloses,
						operatorCloses,
						fixtureDatabaseRemoved: removed,
					}),
				);
			}

			if (errors.length) {
				throw new AggregateError(errors, 'Native finish proof or fixture cleanup failed.');
			}
		},
		15_000,
	);
}
