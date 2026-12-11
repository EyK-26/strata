// A fresh execution started from inside a transaction (sync queue job, inline listener) needs a second
// connection; when every connection is held by such transactions the process hangs with no error.
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens';
import { createApplication } from '/home/user/strata/src/core/runtime/application';
const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'pg', connections: {
	pg: { driver: 'pgsql', url: 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime', max: 2 } } }) });
await app.start();
const job = () => app.run({ kind: 'job', actor: { kind: 'system', policy: 'queue.job' } }, (s) => s.resolve(DATABASE_SESSION_TOKEN).transaction(async (tx) => tx.execute({ text: 'SELECT 1', params: [] })));
const request = () => app.run({ kind: 'command' }, (s) => s.resolve(DATABASE_SESSION_TOKEN).transaction(async (tx) => {
	await tx.execute({ text: 'SELECT 1', params: [] });
	await job(); // e.g. QUEUE_DRIVER=sync dispatch inside the transaction
}));
const settled = Promise.allSettled([request(), request()]).then(() => 'settled');
console.log('two concurrent requests on a 2-connection pool:', await Promise.race([settled, Bun.sleep(5000).then(() => 'HUNG for 5s (no acquisition timeout, no error)')]));
process.exit(0);
