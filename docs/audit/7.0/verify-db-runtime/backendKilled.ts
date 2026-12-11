// A pooled backend dies mid-transaction (failover, idle-killer, admin terminate). Is the pool usable after?
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens';
import { createApplication } from '/home/user/strata/src/core/runtime/application';
const url = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime';
const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'pg', connections: { pg: { driver: 'pgsql', url, max: 1 } } }) });
await app.start();
const admin = new Bun.SQL({ url, max: 1 });
const run = <T>(w: (db: any) => Promise<T>) => app.run({ kind: 'command' }, (s) => w(s.resolve(DATABASE_SESSION_TOKEN)));
const chain = (e: any) => { const out: string[] = []; while (e && out.length < 5) { out.push(`${e.constructor?.name}(${e.code ?? ''}${e.data ? ',' + e.data : ''})`); e = e.errors?.[0] ?? e.cause; } return out.join(' -> '); };
const r = await run((db) => db.transaction(async (tx: any) => {
	const [{ pid }] = await tx.execute({ text: 'SELECT pg_backend_pid() AS pid', params: [] });
	await admin.unsafe('SELECT pg_terminate_backend($1)', [pid]);
	await Bun.sleep(100);
	await tx.execute({ text: 'SELECT 1', params: [] });
})).then(() => 'resolved', chain);
console.log('transaction whose backend died:', r);
for (let i = 0; i < 2; i++) console.log(`next execute #${i + 1}:`, await run((db) => db.execute({ text: 'SELECT 1 AS ok', params: [] })).then((x: any) => JSON.stringify(x), chain));
console.log('next transaction:', await run((db) => db.transaction(async (tx: any) => tx.execute({ text: 'SELECT 1 AS ok', params: [] }))).then((x: any) => JSON.stringify(x), chain));
await admin.close(); await app.stop();
