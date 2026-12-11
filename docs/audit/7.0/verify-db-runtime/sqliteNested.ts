// SQLite (the starter default): a new execution started inside a transaction (what a sync-queue dispatch does)
// waits for the single slot that its own caller holds.
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens';
import { createApplication } from '/home/user/strata/src/core/runtime/application';
const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'm', connections: { m: { driver: 'sqlite', filename: import.meta.dir + '/nested.sqlite' } } }) });
await app.start();
const job = () => app.run({ kind: 'job', actor: { kind: 'system', policy: 'queue.job' } }, (s) => s.resolve(DATABASE_SESSION_TOKEN).execute({ text: 'SELECT 1', params: [] }));
const request = app.run({ kind: 'command' }, (s) => s.resolve(DATABASE_SESSION_TOKEN).transaction(async (tx) => {
	await tx.execute({ text: 'SELECT 1', params: [] });
	await job();
})).then(() => 'settled', (e: any) => 'rejected ' + e.message);
console.log('one request, sqlite:', await Promise.race([request, Bun.sleep(3000).then(() => 'HUNG for 3s')]));
process.exit(0);
