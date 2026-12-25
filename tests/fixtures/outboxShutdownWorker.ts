import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import type { ResourceSpec } from '@getstrata/core/contracts/application';
import { resourceService } from '@getstrata/core/contracts/services';
import { createServiceToken, type ServiceToken } from '@getstrata/core/contracts/token';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import type { RawPool } from '@getstrata/core/database/driverPorts';
import type { DatabaseSession } from '@getstrata/core/database/session';
import {
	createOutboxWorkerTransport,
	createSqlOutboxBindings,
} from '@getstrata/core/events/outbox';
import { createApplication } from '@getstrata/core/runtime/application';
import { currentTenant } from '@getstrata/core/tenant/tenantContext';
import { SQL } from 'bun';

import { runOutboxWorkerCommand } from '../../packages/strata-cli/src/outboxWorker';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { createOutboxMigration } from '../../src/core/events/outbox/migration';
import { createIsolatedPostgres, isolatedConnection } from '../helpers/isolatedPostgres';

if (process.argv.includes('--boot-failure')) {
	const failure = new Error('native boot failure after SIGTERM');
	await runOutboxWorkerCommand({
		boot: () =>
			new Promise<never>((_resolve, reject) => {
				// A real boot holds sockets open while it waits. A signal listener alone does not keep
				// Bun 1.5 alive: the unsettled top-level await would exit with code 13 before SIGTERM.
				const keepAlive = setInterval(() => {}, 60_000);
				process.once('SIGTERM', () => {
					clearInterval(keepAlive);
					reject(failure);
				});
				console.log('BOOTING');
			}),
	});
	throw new Error('Rejected boot unexpectedly completed');
}

// The database is dropped after both native pools close; a killed worker's database is swept by
// the next process that creates one.
const isolated = await createIsolatedPostgres('b2_outbox_sig');
const tenant = { id: 42, slug: 'configured', metadata: { plan: 'custom', region: 'test' } };
let settled = false;
let app!: ReturnType<typeof createApplication>;
const operations = createServiceToken<DatabaseSession>('fixture.shutdown.operations');
const bindings = createSqlOutboxBindings({
	invoke: (input, work) => createPersistenceInvocation(app, 'main')(input, work),
	connection: 'main',
	tenancy: 'rls',
	operations: {
		connection: 'operations',
		invoke: (input, work) => createPersistenceInvocation(app, operations)(input, work),
	},
	leaseMs: 500,
	resolveTenant: async () => tenant,
	listeners: [
		{
			name: 'shutdown-regression',
			event: 'test.created',
			async handle(_event, { signal, database }) {
				if (JSON.stringify(currentTenant()) !== JSON.stringify(tenant))
					throw new Error('Configured tenant resolver must be preserved');
				await database.execute({ text: 'SELECT 1', params: [] });
				console.log('ACTIVE');
				await new Promise<void>((resolve) =>
					signal.addEventListener('abort', () => resolve(), { once: true }),
				);
				await Bun.sleep(30);
				settled = true;
				console.log('FINISHED');
			},
		},
	],
});
const worker = createOutboxWorkerTransport(bindings.token);
const database = createDatabaseBindings({
	default: 'main',
	connections: { main: isolatedConnection(isolated), operations: isolatedConnection(isolated) },
	isolated: { connection: 'operations', token: operations },
	preparation: [bindings.token],
});
const pools = database.filter((declaration) => declaration.kind === 'resource');
if (pools.length !== 2) throw new Error('Expected main and operations pools');
let remaining = pools.length;
app = createApplication({
	services: [...bindings.services, ...database],
	transports: [worker.transport],
	providers: [
		{
			name: 'shutdown-observer',
			async setup(scope) {
				await scope.acquire({
					name: 'shutdown-observer',
					open: () => ({ ok: true, value: {} }),
					drain: async () => {
						if (!settled)
							throw new Error('Infrastructure drained before actual listener settlement');
						const inspection = new SQL({ ...postgresUrlOptions(isolated.url), max: 1 });
						try {
							const [row] = await inspection<{ status: string }[]>`
								SELECT status FROM strata_outbox_delivery`;
							if (row?.status !== 'processing')
								throw new Error('Aborted delivery must retain its recoverable lease');
						} finally {
							await inspection.close();
						}
						console.log('DRAINED');
					},
					flush: () => {
						console.log('FLUSHED');
					},
					close: () => {},
				});
			},
		},
	],
	overrides: pools.map((pool) =>
		resourceService(pool.token as ServiceToken<RawPool>, {
			lifetime: 'application',
			dependencies: pool.dependencies,
			create: (...dependencies) => {
				const resource = pool.create(...(dependencies as never[])) as ResourceSpec<RawPool>;
				return {
					...resource,
					async open(signal) {
						const opened = await resource.open(signal);
						if (!opened.ok) return opened;
						const native = opened.value;
						return {
							ok: true,
							value: {
								...native,
								async close() {
									await native.close();
									if (--remaining > 0) return;
									await isolated.drop();
									console.log('CLOSED');
								},
							},
						};
					},
				};
			},
		}),
	),
});
await runOutboxWorkerCommand({
	boot: async () => {
		await app.start();
		const invoke = createPersistenceInvocation(app, 'main');
		const outbox = await app.run((scope) => scope.resolve(bindings.token));
		await invoke({ kind: 'command', tenant: { id: tenant.id } }, async ({ database, policy }) => {
			await createOutboxMigration('outbox').up({
				unsafe: async <T>(text: string, params: readonly unknown[] = []) =>
					Array.from(await database.execute<T>({ text, params })),
			});
			await policy.run(database, { kind: 'tenant', tenantId: tenant.id }, (selected) =>
				outbox.publish(selected, 'test.created', {}, { tenantId: tenant.id }),
			);
		});
		return { application: app, outboxWorker: worker };
	},
});
