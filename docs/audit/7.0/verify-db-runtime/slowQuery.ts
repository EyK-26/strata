// A request deadline does not cancel an admitted query; no statement or transaction timeout exists.
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens';
import { createApplication } from '/home/user/strata/src/core/runtime/application';
const url = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime';
const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'main', connections: { main: { driver: 'pgsql', url, max: 2 } } }) });
await app.start();
const observer = new Bun.SQL({ url, max: 1 });
const t0 = performance.now();
const p = app.run({ kind: 'request', deadlineAtMs: Date.now() + 1000 }, (s) =>
	s.resolve(DATABASE_SESSION_TOKEN).transaction(async (tx) => tx.execute({ text: "SELECT pg_sleep(4), 'audit-slow' AS tag", params: [] })),
).then(() => 'resolved', (e: any) => `rejected ${e?.errors?.[0]?.code ?? e?.code}`);
await Bun.sleep(2000);
const active = await observer.unsafe("SELECT state, now() - query_start AS running FROM pg_stat_activity WHERE query LIKE '%audit-slow%' AND pid <> pg_backend_pid()");
console.log('2s after a 1s deadline, server still runs the query:', JSON.stringify(active));
console.log('request settled:', await p, `after ${Math.round(performance.now() - t0)}ms`);
for (const key of ['statementTimeout', 'idleInTransactionTimeout', 'queryTimeout']) {
	try { createDatabaseBindings({ default: 'm', connections: { m: { driver: 'pgsql', url, [key]: 5 } as any } }); console.log(key, 'accepted'); }
	catch (e: any) { console.log(`option ${key} ->`, e.code); }
}
await observer.close(); await app.stop();
