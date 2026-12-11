// SQLite: an open transaction that awaits I/O blocks every other query in the process, reads included.
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens';
import { createApplication } from '/home/user/strata/src/core/runtime/application';

const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'main', connections: { main: { driver: 'sqlite', filename: import.meta.dir + '/sq.sqlite' } } }) });
await app.start();
const run = <T>(w: (db: any) => Promise<T>) => app.run({ kind: 'command' }, (s) => w(s.resolve(DATABASE_SESSION_TOKEN)));
await run((db) => db.execute({ text: 'CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v TEXT)', params: [] }));
const slow = run((db) => db.transaction(async (tx: any) => {
	await tx.execute({ text: "INSERT INTO t (v) VALUES ('x')", params: [] });
	await Bun.sleep(1500); // e.g. an HTTP call to a payment provider inside the transaction
}));
await Bun.sleep(50);
const t0 = performance.now();
await run((db) => db.execute({ text: 'SELECT count(*) AS n FROM t', params: [] }));
console.log(`unrelated read waited ${Math.round(performance.now() - t0)}ms behind the open transaction`);
await slow;
await app.stop();
