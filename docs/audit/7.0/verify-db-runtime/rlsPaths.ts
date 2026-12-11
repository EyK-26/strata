// RLS paths through the real persistence invocation, connected as the restricted strata_app role.
import { createPersistenceInvocation } from '/home/user/strata/src/bootstrap/persistenceInvocation';
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { createApplication } from '/home/user/strata/src/core/runtime/application';

const url = 'postgresql://strata_app:dev-strata-app-change-me@localhost:5432/audit_verify_db_runtime';
const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'main', connections: { main: { driver: 'pgsql', url, max: 1 } } }) });
await app.start();
const invoke = createPersistenceInvocation(app, 'main');
const count = async (s: any) => {
	const rows = await s.execute({ text: 'SELECT tenant_id, count(*)::int AS n FROM notes GROUP BY 1 ORDER BY 1', params: [] });
	return JSON.stringify(rows.map((r: any) => [r.tenant_id, r.n]));
};
const env = { kind: 'job' as const, actor: { kind: 'system' as const, policy: 'queue.job' }, tenant: { id: 1 } };

await invoke(env, async ({ database, policy }) => {
	console.log('A. no policy (unscoped execute):', await count(database));
	console.log('B. tenant 1 scope:', await policy.run(database, { kind: 'tenant', tenantId: 1 }, count));
	let c: string;
	try { const p = policy.run(database, { kind: 'tenant', tenantId: 2 }, count); c = await p.catch((e) => 'rejected (async): ' + e.message); }
	catch (e: any) { c = 'THROWN SYNCHRONOUSLY: ' + e.message; }
	console.log('C. tenant 2 scope from tenant-1 execution:', c);
	console.log('D. bypass nested inside tenant-1 scope:', await policy.run(database, { kind: 'tenant', tenantId: 1 }, (tx) => policy.run(tx, { kind: 'bypass' }, count)));
	console.log('E. raw set_config inside tenant-1 scope:', await policy.run(database, { kind: 'tenant', tenantId: 1 }, async (tx) => {
		await tx.execute({ text: "SELECT set_config('app.tenant_id', '2', true)", params: [] });
		return count(tx);
	}));
	// F. A session-level (is_local=false) setting, e.g. a developer's `SET app.bypass_rls = 'true'`.
	await database.execute({ text: "SELECT set_config('app.bypass_rls', 'true', false)", params: [] });
});
// A different, later execution with NO tenant and no policy, sharing the pooled connection (max 1).
await invoke({ kind: 'command', actor: { kind: 'system', policy: 'other' } }, async ({ database }) => {
	console.log('F. later unrelated execution, no policy, same pooled connection:', await count(database));
});
await app.stop();
