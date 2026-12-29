import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { SQL } from 'bun';

import { createMetricsRoutes } from '#bootstrap/metricsRoutes';
import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { runOutboxWorkerCommand } from '#cli/outboxWorker';
import { createServiceToken } from '#core/contracts/token';
import type { DatabasePoolMetrics } from '#core/database/acquisitionMetrics';
import { createDatabaseBindings } from '#core/database/bindings';
import { createOwnedReadOnlyObservation } from '#core/database/ownedReadOnlyObservation';
import type {
	DatabaseSession,
	TransactionOptions,
	TransactionSession,
} from '#core/database/session';
import { DATABASE_MANAGER_TOKEN, DATABASE_POOL_METRICS_TOKEN } from '#core/database/tokens';
import {
	createOutboxMetricsCollector,
	createOutboxWorkerTransport,
	createSqlOutboxBindings,
	type DurableListener,
	type SqlOutbox,
} from '#core/events/outbox/index';
import { createApplication } from '#core/runtime/application';
import { currentWorkspace } from '#core/workspace/workspaceContext';

import { ServiceContainer } from '../../src/core/contracts/container';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { snapshotQuery } from '../../src/core/events/outbox/metrics';
import { createOutboxMigration } from '../../src/core/events/outbox/migration';
import { bounded, deferred, pending } from '../fixtures/applicationOwnershipSupport';
import { type IsolatedPostgres, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { sessionSql } from '../helpers/nativePersistenceApplication';
import { createOperationsRole } from '../helpers/operationsRole';

const adminUrl = process.env.MIGRATION_DATABASE_URL;

const restrictedUrl = process.env.RLS_TEST_DATABASE_URL ?? process.env.APP_DATABASE_URL;

const workspace = { id: 101, slug: 'outbox', metadata: { plan: 'free', region: 'eu' } };

/** Reports the workspace of the context it is called in. */
const WORKSPACE_PROBE = createServiceToken<{ workspace(): number | null }>(
	'fixture.outbox-workspace-probe',
);

/** The application container the outbox's listeners receive as `services`. */
const listenerServices = new ServiceContainer();

listenerServices.set(WORKSPACE_PROBE, { workspace: () => currentWorkspace()?.id ?? null });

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

/** Resolves with the first row a query returns. */
async function firstRow<Row>(sql: SQL, text: string, params: unknown[] = []): Promise<Row> {
	for (;;) {
		const [row] = await sql.unsafe<Row[]>(text, params);

		if (row) {
			return row;
		}

		await Bun.sleep(10);
	}
}

describe.skipIf(!adminUrl || !restrictedUrl)('Postgres outbox with restricted-role RLS', () => {
	const database = `outbox_${crypto.randomUUID().replaceAll('-', '')}`;

	let control: SQL;

	let admin: SQL;

	let pool: SQL;

	let pools: DatabasePoolMetrics;

	let application: ReturnType<typeof createApplication>;

	let invoke: ReturnType<typeof createPersistenceInvocation>;

	let operationsInvoke: ReturnType<typeof createPersistenceInvocation>;

	let operations: Awaited<ReturnType<typeof createOperationsRole>>;

	const operationsSession = createServiceToken<DatabaseSession>('fixture.sql-outbox.operations');

	let outbox: SqlOutbox;

	let handler: DurableListener['handle'] = async () => {};

	let observeReadOnly: ReturnType<typeof createOwnedReadOnlyObservation>;

	const run = <T>(work: (selected: DatabaseSession) => T | Promise<T>) =>
		invoke({ kind: 'command' }, ({ database }) => work(database));

	const runInTransaction = <T>(
		work: (selected: TransactionSession) => T | Promise<T>,
		options?: TransactionOptions,
	) => run((database) => database.transaction(work, options));

	const runWithWorkspaceDatabase = <T>(
		value: typeof workspace,
		work: (selected: TransactionSession) => T | Promise<T>,
	) =>
		invoke({ kind: 'command', workspace: { id: value.id } }, ({ database, policy }) =>
			policy.run(database, { kind: 'workspace', workspaceId: value.id }, work),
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
	) => outbox.publish(selected, name, payload, { ...options, workspaceId: workspace.id });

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
      CREATE TABLE effects (event_id VARCHAR(64) PRIMARY KEY, workspace_id INTEGER NOT NULL);
      ALTER TABLE effects ENABLE ROW LEVEL SECURITY; ALTER TABLE effects FORCE ROW LEVEL SECURITY;
      CREATE POLICY workspace_scope ON effects USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::integer);
      GRANT SELECT, INSERT ON effects TO "${role.role}";`);
		const connection = { url: workerUrl, max: 8 };

		const bindings = createSqlOutboxBindings({
			invoke: (input, work) => invoke(input, work),
			operations: {
				connection: 'operations',
				invoke: (input, work, options) => operationsInvoke(input, work, options),
			},
			connection: 'main',
			workspaces: true,
			resolveWorkspace: async () => workspace,
			services: listenerServices,
			listeners: [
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
			main: connection,
			operations: { connection: { url: operations.url, max: 8 }, token: operationsSession },
			preparation: [bindings.token],
		});

		application = createApplication({
			providers: [],
			services: [...databaseBindings, ...bindings.services],
		});
		await application.start();
		pools = await application.run((scope) => scope.resolve(DATABASE_POOL_METRICS_TOKEN));
		invoke = createPersistenceInvocation(application);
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
		outbox = await application.run((scope) => scope.resolve(bindings.token));
		observeReadOnly = createOwnedReadOnlyObservation(application, operationsSession);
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

	test('platform observations are bounded, read-only and restore restricted-role scope', async () => {
		const collector = collect({ sampleLimit: 2 });

		try {
			const empty = await collector.collect();

			expect(empty.states.every((row) => row.count === 0)).toBe(true);
			await admin.unsafe(
				`INSERT INTO strata_outbox_event (id, name, version, workspace_id, payload, created_at) VALUES ('metrics', 'private-name', 1, 999, 'private-payload', 1)`,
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

			// Due since 1970: its lateness is the time in seconds, give or take 50.
			expect(
				snapshot.states.find((row) => row.state === 'pending_due')?.actionableLatenessSeconds,
			).toBeCloseTo(Date.now() / 1000, -2);
			expect(
				snapshot.states.find((row) => row.state === 'processing_active')?.actionableLatenessSeconds,
			).toBe(null);

			const { routes } = createMetricsRoutes({
				authorization: { token: 'outbox-metrics-fixture', production: false },
				outbox: { observeReadOnly, sampleLimit: 2 },
				queue: { redisUrl: 'invalid-url', queueKeys: ['high', 'default', 'low'] },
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

			const base = new URL('../../src/core/', import.meta.url);

			const processSnapshots = await Promise.all(
				Array.from({ length: 3 }, async () => {
					const code = `
          import {createDatabaseBindings} from ${JSON.stringify(new URL('database/bindings.ts', base).pathname)};
          import {createApplication} from ${JSON.stringify(new URL('runtime/application.ts', base).pathname)};
          import {createOwnedReadOnlyObservation} from ${JSON.stringify(new URL('database/ownedReadOnlyObservation.ts', base).pathname)};
          import {createOutboxMetricsCollector} from ${JSON.stringify(new URL('events/outbox/index.ts', base).pathname)};
          import {createServiceToken} from '#core/contracts/token';
          const connection={url:process.env.OUTBOX_TEST_DATABASE_URL,max:2};
          const operations={url:process.env.OUTBOX_TEST_OPERATIONS_URL,max:2};
          const token=createServiceToken("fixture.child.operations");
          const app=createApplication({providers:[],services:createDatabaseBindings({main:connection,operations:{connection:operations,token}})});
          await app.start();
          const collector=createOutboxMetricsCollector({sampleLimit:2,observeReadOnly:createOwnedReadOnlyObservation(app,token)});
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

					const [output, errors, exitCode] = await Promise.all([
						new Response(child.stdout).text(),
						new Response(child.stderr).text(),
						child.exited,
					]);

					expect(exitCode, errors).toBe(0);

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
			await runWithWorkspaceDatabase(workspace, async (selected) => {
				await expect(outbox.processNext()).rejects.toThrow('outside business transactions');
				const duringBusiness = await collector.collect();

				expect(duringBusiness.states.map(({ state, count }) => ({ state, count }))).toEqual(
					snapshot.states.map(({ state, count }) => ({ state, count })),
				);
				const [retainedScope] = await selected.execute<{
					workspace: string;
					bypass: string | null;
				}>({
					text: "SELECT current_setting('app.workspace_id',true) AS workspace,current_setting('app.bypass_rls',true) AS bypass",
					params: [],
				});

				expect(retainedScope?.workspace).toBe('101');
				expect(retainedScope?.bypass).not.toBe('true');
			});
			await runWithOperations(async (selected) => {
				const deny = async () => {
					const before = pools.snapshot();

					await expect(outbox.processNext()).rejects.toThrow('outside business transactions');
					await expect(collector.collect()).rejects.toThrow('independent transaction');
					expect(pools.snapshot()).toEqual(before);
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
			`INSERT INTO strata_outbox_event (id, name, version, workspace_id, payload, created_at) VALUES ('metrics-plan', 'private', 1, 999, 'private', 1)`,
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

		try {
			await expect(
				runInTransaction(
					async () => {
						admissions++;
					},
					{ acquisitionSignal: AbortSignal.timeout(50) },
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

	test('a transaction waits for a saturated pool and keeps restricted-role workspace scopes', async () => {
		const reserved = await saturate();

		const operation = invoke(
			{ kind: 'command', workspace: { id: workspace.id } },
			({ database, policy }) =>
				database.transaction(async (selected) => {
					await policy.run(
						selected,
						{ kind: 'workspace', workspaceId: workspace.id },
						async (scoped) => {
							const db = sessionSql(scoped);

							const [settings] = await db.unsafe<{ bypass: string; workspace: string }>(
								"SELECT current_setting('app.bypass_rls', true) AS bypass, current_setting('app.workspace_id', true) AS workspace",
							);

							expect(settings?.workspace).toBe('101');
							expect(settings?.bypass).not.toBe('true');
							await scoped.transaction((child) => sessionSql(child).unsafe('SELECT 1'));
							await Bun.sleep(20);
						},
					);
				}),
		);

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
		expect(
			await runInTransaction((selected) =>
				sessionSql(selected).unsafe('SELECT * FROM strata_outbox_event'),
			),
		).toEqual([]);
	});

	/** An application of its own whose worker claims from this suite's tables. */
	async function managedWorker() {
		const bindings = createSqlOutboxBindings({
			connection: 'main',
			workspaces: true,
			listeners: [{ name: 'probe', event: 'idle', async handle() {} }],
			invoke: (...args) => createPersistenceInvocation(managed)(...args),
			operations: {
				connection: 'operations',
				invoke: (...args) => createPersistenceInvocation(managed, operationsSession)(...args),
			},
		});

		const worker = createOutboxWorkerTransport(bindings.token);

		const managed = createApplication({
			providers: [],
			services: [
				...createDatabaseBindings({
					main: { url: workerUrl },
					operations: { connection: { url: operations.url, max: 8 }, token: operationsSession },
					preparation: [bindings.token],
				}),
				...bindings.services,
			],
			transports: [worker.transport],
		});

		await managed.start();

		return { managed, worker };
	}

	test('a stop ends the first claim while it waits for a lock', async () => {
		const { managed, worker } = await managedWorker();

		await admin.begin(async (holder) => {
			await holder.unsafe('LOCK TABLE strata_outbox_delivery IN ACCESS EXCLUSIVE MODE');
			const [session] = await holder.unsafe<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');

			const running = worker.start();

			await firstRow(
				admin,
				`SELECT 1 FROM pg_stat_activity WHERE usename = $1 AND $2 = ANY(pg_blocking_pids(pid))`,
				[operations.role, session?.pid],
			);
			expect((await managed.stop()).successful).toBe(true);
			await running;
			await worker.completion;
		});
	});

	test('a claim the database refuses ends the worker with that failure', async () => {
		const { managed, worker } = await managedWorker();

		await admin.unsafe(`REVOKE UPDATE ON strata_outbox_delivery FROM ${operations.role}`);

		try {
			await expect(causalFailure(worker.start())).rejects.toThrow('permission denied');
			expect((await managed.stop()).successful).toBe(false);
		} finally {
			await admin.unsafe(`GRANT UPDATE ON strata_outbox_delivery TO ${operations.role}`);
		}
	});

	test('managed configured worker preserves workspace extensions and restricted-role RLS', async () => {
		const id = 'managed-configured';

		let observed: unknown;

		let managed!: ReturnType<typeof createApplication>;

		const bindings = createSqlOutboxBindings({
			connection: 'main',
			workspaces: true,
			leaseMs: 300,
			invoke: (input, work) => createPersistenceInvocation(managed)(input, work),
			operations: {
				connection: 'operations',
				invoke: (input, work, options) =>
					createPersistenceInvocation(managed, operationsSession)(input, work, options),
			},
			resolveWorkspace: async () => workspace,
			listeners: [
				{
					name: 'effect',
					event: 'order',
					async handle(event, { database }) {
						const db = sessionSql(database);

						observed = currentWorkspace();
						const [scope] = await db.unsafe<{ workspace_id: string }>(
							"SELECT current_setting('app.workspace_id') AS workspace_id",
						);

						expect(scope?.workspace_id).toBe('101');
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
					main: { url: workerUrl, max: 8 },
					operations: { connection: { url: operations.url, max: 8 }, token: operationsSession },
					preparation: [bindings.token],
				}),
				...bindings.services,
			],
			transports: [worker.transport],
		});
		await managed.start();
		const publisher = make(async () => {});

		await runWithWorkspaceDatabase(workspace, (selected) =>
			publisher.publish(selected, 'order', {}, { id, workspaceId: workspace.id }),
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

			expect(observed).toEqual(workspace);
			expect(await pool.unsafe('SELECT * FROM effects WHERE event_id=$1', [id])).toEqual([]);
			await runWithWorkspaceDatabase(workspace, async (selected) => {
				const db = sessionSql(selected);

				expect(await db.unsafe('SELECT * FROM effects WHERE event_id=$1', [id])).toEqual([
					{ event_id: id, workspace_id: 101 },
				]);
			});
		} finally {
			await worker.stop();
			await running;
			await admin.unsafe('DELETE FROM effects WHERE event_id=$1', [id]);
			await admin.unsafe('DELETE FROM strata_outbox_event WHERE id=$1', [id]);
		}
	});

	test('workspace publication rolls back atomically and delivery runs with captured RLS scope', async () => {
		const outbox = make(async (event, { database, services }) => {
			const db = sessionSql(database);

			expect(currentWorkspace()?.id).toBe(workspace.id);
			// Application services resolve inside the delivery's workspace context.
			expect(services.resolve(WORKSPACE_PROBE).workspace()).toBe(workspace.id);
			expect(services.has(DATABASE_MANAGER_TOKEN)).toBe(false);
			const [settings] = await db.unsafe<{ bypass: string; workspace: string }>(
				"SELECT current_setting('app.bypass_rls', true) AS bypass, current_setting('app.workspace_id', true) AS workspace",
			);

			expect(settings?.workspace).toBe('101');
			expect(settings?.bypass).not.toBe('true');
			await db.unsafe('INSERT INTO effects VALUES ($1, $2) ON CONFLICT DO NOTHING', [
				event.id,
				workspace.id,
			]);
			expect(
				await db.unsafe('SELECT * FROM effects WHERE workspace_id <> $1', [workspace.id]),
			).toEqual([]);
		});

		await expect(
			runWithWorkspaceDatabase(workspace, async (selected) => {
				await publish(selected, 'order', 1, { id: 'rolled-back' });
				throw new Error('rollback');
			}),
		).rejects.toThrow('rollback');
		expect(Array.from(await admin.unsafe<unknown[]>('SELECT * FROM strata_outbox_event'))).toEqual(
			[],
		);
		await runWithWorkspaceDatabase(workspace, (selected) =>
			publish(selected, 'order', 1, { id: 'committed' }),
		);
		expect(Array.from(await admin.unsafe<unknown[]>('SELECT * FROM effects'))).toEqual([]);
		// Anonymous/current-workspace RLS cannot inspect another workspace's delivery.
		expect(
			await runInTransaction((selected) =>
				sessionSql(selected).unsafe('SELECT * FROM strata_outbox_event'),
			),
		).toEqual([]);
		expect(await outbox.processNext()).toBe(true);
		expect(Array.from(await admin.unsafe<unknown[]>('SELECT * FROM effects'))).toEqual([
			{ event_id: 'committed', workspace_id: 101 },
		]);
		expect(
			await runWithOperations((selected) => outbox.getDelivery(selected, 'committed', 'effect')),
		).toMatchObject({ status: 'completed', attempts: 1 });
	});
	test('a workspace publishes its id again, and another cannot take that id', async () => {
		const id = 'shared-id';

		const from = (workspaceId: number) =>
			runWithWorkspaceDatabase({ ...workspace, id: workspaceId }, (selected) =>
				outbox.publish(selected, 'order', { value: 1 }, { id }),
			);

		try {
			expect(await from(workspace.id)).toBe(id);
			expect(await from(workspace.id)).toBe(id);
			await expect(from(102)).rejects.toThrow('Conflicting durable event ID.');
			expect(
				await admin.unsafe(
					'SELECT workspace_id::int AS workspace_id FROM strata_outbox_event JOIN strata_outbox_delivery ON event_id = id WHERE id = $1',
					[id],
				),
			).toEqual([{ workspace_id: workspace.id }]);
		} finally {
			await admin.unsafe('DELETE FROM strata_outbox_event WHERE id=$1', [id]);
		}
	});
	test('public delivery inspection retains caller RLS and native operations access', async () => {
		const outbox = make(async () => {});

		const id = 'inspection-private';

		try {
			await runWithWorkspaceDatabase(workspace, (selected) =>
				publish(selected, 'order', { secret: 'not-in-snapshot' }, { id }),
			);
			expect(
				await runWithWorkspaceDatabase(workspace, (selected) =>
					outbox.getDelivery(selected, id, 'effect'),
				),
			).toEqual({
				status: 'pending',
				attempts: 0,
				maxAttempts: 5,
			});
			expect(
				await runWithWorkspaceDatabase({ ...workspace, id: 102 }, (selected) =>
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
			await runWithWorkspaceDatabase(workspace, async (selected) => {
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
	test('three workers claim independently; listener retry rolls back its workspace writes', async () => {
		const outbox = make(async (event, { database }) => {
			const db = sessionSql(database);

			await db.unsafe('INSERT INTO effects VALUES ($1, $2)', [event.id, workspace.id]);

			if (event.id === 'retry') {
				throw new Error('redacted');
			}
		});

		for (const id of ['parallel-1', 'parallel-2', 'retry']) {
			await runWithWorkspaceDatabase(workspace, (selected) =>
				publish(selected, 'order', 1, { id }),
			);
		}

		const claims = await Promise.all([
			outbox.processNext(),
			outbox.processNext(),
			outbox.processNext(),
		]);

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
				workspace.id,
			]);
		});

		await runWithWorkspaceDatabase(workspace, (selected) =>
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
					await admin.unsafe<{ event_id: string; workspace_id: number }[]>(
						"SELECT event_id, workspace_id FROM effects WHERE event_id='crash'",
					),
				),
			).toEqual([{ event_id: 'crash', workspace_id: workspace.id }]);
			const [interrupted] = await admin.unsafe<{ status: string; attempts: number }[]>(
				"SELECT status, attempts FROM strata_outbox_delivery WHERE event_id='crash'",
			);

			expect(interrupted).toEqual({ status: 'processing', attempts: 1 });
			// The child could renew until it died, so use the deadline it left in PostgreSQL.
			await admin.unsafe(`SELECT pg_sleep(GREATEST(0, lease_until -
				CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS BIGINT) + 1) / 1000.0)
				FROM strata_outbox_delivery WHERE event_id = 'crash'`);
			expect(await outbox.processNext()).toBe(true);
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
	});
});

for (const boundary of ['drain', 'failure', 'expired lease', 'shutdown deadline'] as const) {
	const finishDuringStop = async (
		database: IsolatedPostgres,
		admin: SQL,
		operations: { url: string; role: string },
	) => {
		const gate = 741232;

		const failure = 'OUTBOX_FINISH_NATIVE_SENTINEL';

		const expires = boundary === 'expired lease';

		const runtime = new URL(restrictedUrl ?? '');

		runtime.pathname = `/${database.name}`;
		await createOutboxMigration('finish-proof', { rls: true }).up(admin);
		await admin.unsafe(
			`GRANT SELECT, INSERT, UPDATE ON strata_outbox_event, strata_outbox_delivery TO "${runtime.username}"`,
		);

		if (!expires) {
			await admin.unsafe(`CREATE FUNCTION hold_finish() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN
					PERFORM pg_advisory_xact_lock(${gate});
					${boundary === 'failure' ? `RAISE EXCEPTION '${failure}';` : ''}
					RETURN NEW;
				END $$`);
			await admin.unsafe(`CREATE TRIGGER hold_finish BEFORE UPDATE ON strata_outbox_delivery
				FOR EACH ROW WHEN (NEW.status = 'completed') EXECUTE FUNCTION hold_finish()`);
		}

		const entered = deferred();

		const releaseListener = deferred();

		const operationsSession = createServiceToken<DatabaseSession>('fixture.finish.operations');

		const bindings = createSqlOutboxBindings({
			connection: 'main',
			workspaces: true,
			leaseMs: expires ? 1_500 : 60_000,
			invoke: (...args) => createPersistenceInvocation(application)(...args),
			operations: {
				connection: 'operations',
				invoke: (...args) => createPersistenceInvocation(application, operationsSession)(...args),
			},
			resolveWorkspace: async () => workspace,
			listeners: [
				{
					name: 'finish-proof',
					event: 'finish.created',
					async handle() {
						entered.resolve();
						await releaseListener.promise;
					},
				},
			],
		});

		const worker = createOutboxWorkerTransport(bindings.token, { pollMs: 10 });

		const application = createApplication({
			providers: [],
			shutdownTimeoutMs: boundary === 'shutdown deadline' ? 1_000 : undefined,
			services: [
				...createDatabaseBindings({
					main: { url: runtime.href, max: 3 },
					operations: { connection: { url: operations.url, max: 3 }, token: operationsSession },
					preparation: [bindings.token],
				}),
				...bindings.services,
			],
			transports: [worker.transport],
		});

		await application.start();
		const invoke = createPersistenceInvocation(application);

		const outbox = await application.run((scope) => scope.resolve(bindings.token));

		const publish = (id: string) =>
			invoke({ kind: 'command', workspace: { id: workspace.id } }, (ports) =>
				ports.policy.run(
					ports.database,
					{ kind: 'workspace', workspaceId: workspace.id },
					(selected) =>
						outbox.publish(selected, 'finish.created', {}, { workspaceId: workspace.id, id }),
				),
			);

		const delivery = async (id: string) =>
			(
				await admin.unsafe<{ status: string; attempts: number; completed: boolean }[]>(
					`SELECT status, attempts, completed_at IS NOT NULL AS completed
					FROM strata_outbox_delivery WHERE event_id = $1`,
					[id],
				)
			)[0];

		await publish('a-admitted-finish');
		await publish('z-unadmitted-successor');
		const running = worker.start().then(
			() => undefined,
			(error: unknown) => error,
		);

		const completion = worker.completion.then(
			() => undefined,
			(error: unknown) => error,
		);

		const locked = deferred<number>();

		const releaseLock = deferred();

		let locking: Promise<unknown> | undefined;

		let stopping: ReturnType<typeof application.stop> | undefined;

		try {
			await entered.promise;
			locking = admin.begin(async (transaction) => {
				await transaction.unsafe(
					expires
						? "SELECT 1 FROM strata_outbox_delivery WHERE event_id = 'a-admitted-finish' FOR UPDATE"
						: `SELECT pg_advisory_xact_lock(${gate})`,
				);
				const [row] = await transaction.unsafe<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');

				locked.resolve(Number(row?.pid));
				await releaseLock.promise;
			});
			const holder = await locked.promise;

			releaseListener.resolve();
			// The worker's session waits for the lock while it records the outcome.
			const waiting = `SELECT pid FROM pg_stat_activity WHERE datname = current_database()
				AND usename = $1 AND wait_event_type = 'Lock' AND $2 = ANY(pg_blocking_pids(pid))`;

			await firstRow(admin, waiting, [operations.role, holder]);
			stopping = application.stop();
			await pending(stopping);
			await pending(running);
			await pending(completion);
			await expect(invoke({ kind: 'command' }, async () => {})).rejects.toThrow();

			if (expires) {
				await firstRow(
					admin,
					`SELECT 1 FROM strata_outbox_delivery WHERE event_id = 'a-admitted-finish'
						AND lease_until <= EXTRACT(EPOCH FROM clock_timestamp()) * 1000`,
				);
			}

			expect(await admin.unsafe(waiting, [operations.role, holder])).toHaveLength(1);

			if (boundary === 'shutdown deadline') {
				expect(await stopping).toMatchObject({ timedOut: true, successful: false });
				await pending(completion);
			}

			releaseLock.resolve();
			await locking;
			const stopped = await stopping;

			const failures = [await running, await completion];

			if (boundary === 'failure') {
				for (const error of [...failures, ...stopped.snapshot.errors.map(({ error }) => error)]) {
					expect(failureMessages(error)).toContain(failure);
				}

				expect(stopped.snapshot.errors).not.toHaveLength(0);
				expect(stopped.successful).toBe(false);
				expect(stopped.snapshot.retainedResources).not.toHaveLength(0);
			} else if (boundary !== 'shutdown deadline') {
				expect(failures).toEqual([undefined, undefined]);
				expect(stopped.successful).toBe(true);
				expect(stopped.snapshot.retainedResources).toEqual([]);
			}

			expect(await delivery('a-admitted-finish')).toEqual(
				boundary === 'drain'
					? { status: 'completed', attempts: 1, completed: true }
					: { status: 'processing', attempts: 1, completed: false },
			);
			expect(await delivery('z-unadmitted-successor')).toEqual({
				status: 'pending',
				attempts: 0,
				completed: false,
			});
		} finally {
			releaseListener.resolve();
			releaseLock.resolve();
			await locking;
			await (stopping ?? application.stop());
			await running;
		}
	};

	test.skipIf(!adminUrl || !restrictedUrl)(
		`native admitted outbox finish during application stop: ${boundary}`,
		async () => {
			let dropRole: (() => Promise<void>) | undefined;

			try {
				await withIsolatedPostgres(async (database) => {
					const operations = await createOperationsRole(database.url);

					dropRole = operations.drop;
					const admin = new SQL(postgresUrlOptions(database.url));

					try {
						await finishDuringStop(database, admin, operations);
					} finally {
						await admin.close();
					}
				}, 'outbox_finish');
			} finally {
				await dropRole?.();
			}
		},
	);
}
