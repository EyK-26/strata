// No isolation-level option; under RLS the scope's own statements run first, so SET TRANSACTION is impossible.
import { createPersistenceInvocation } from '/home/user/strata/src/bootstrap/persistenceInvocation';
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { createApplication } from '/home/user/strata/src/core/runtime/application';
const url = 'postgresql://strata_app:dev-strata-app-change-me@localhost:5432/audit_verify_db_runtime';
const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'main', connections: { main: { driver: 'pgsql', url, max: 2 } } }) });
await app.start();
const invoke = createPersistenceInvocation(app, 'main');
await invoke({ kind: 'request', tenant: { id: 1 } }, async ({ database, policy }) => {
	const plain = await database.transaction(async (tx) => { await tx.execute({ text: 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE', params: [] }); return 'ok'; }).catch((e: any) => e.code);
	console.log('plain transaction, SET TRANSACTION first:', plain);
	const scoped = await policy.run(database, { kind: 'tenant', tenantId: 1 }, async (tx) => { await tx.execute({ text: 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE', params: [] }); return 'ok'; })
		.catch((e: any) => `${e.code} (cause: ${e.cause?.message ?? e.cause?.cause?.message})`);
	console.log('RLS tenant scope (what every RLS request handler runs in):', scoped);
});
await app.stop();
