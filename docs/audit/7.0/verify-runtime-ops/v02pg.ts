// OPS-02: K concurrent executions, each one Postgres transaction (pool max 50, 20 ms query).
import { createApplication } from '/home/user/strata/src/core/runtime/application.ts';
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings.ts';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens.ts';
const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'main',
	connections: { main: { driver: 'pgsql', url: 'postgresql://postgres:pw@localhost:5432/audit_verify_runtime_ops', max: 50 } } }) });
await app.start();
const once = (k: number) => Promise.all(Array.from({ length: k }, () => app.run({ kind: 'request', actor: { kind: 'system', policy: 'audit' } },
	async (scope) => scope.resolve(DATABASE_SESSION_TOKEN).transaction((tx) => tx.execute({ text: 'SELECT pg_sleep(0.02)', params: [] })))));
await once(100); // warm the pool
for (const k of (process.argv[2] ?? '50,100,200,400').split(',').map(Number)) {
	const t = performance.now(); await once(k); const ms = performance.now() - t;
	console.log(`K=${k} wall=${ms.toFixed(0)}ms ideal~${((k / 50) * 20).toFixed(0)}ms perTx=${((ms * 1000) / k).toFixed(0)}us`);
}
console.log('stop', (await app.stop()).successful);
