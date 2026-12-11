// Each SQLite/MySQL read-only observation (used by /metrics collectors) spawns a fresh Bun process.
import { createSqliteConnection } from '/home/user/strata/src/core/database/sqliteConnection';
const c = createSqliteConnection(import.meta.dir + '/obs.sqlite');
await c.unsafe('CREATE TABLE IF NOT EXISTS failed_job (id INTEGER PRIMARY KEY)');
const times: number[] = [];
for (let i = 0; i < 5; i++) {
	const t0 = performance.now();
	await c.observeReadOnly(async (db) => db.unsafe('SELECT count(*) AS n FROM failed_job'), { signal: new AbortController().signal, timeoutMs: 5000 });
	times.push(Math.round(performance.now() - t0));
}
console.log('observeReadOnly latency per call (ms):', times.join(', '), ' vs in-process query: ~0.05ms');
c.close();
