// withMigrationLock takes a session-level advisory lock through a pool: lock and unlock may run on different connections.
import { withMigrationLock } from '/home/user/strata/src/core/database/migrations/advisoryLock';
const url = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime';
const db = new Bun.SQL(url); // the migration connection type (a pool, default max 10)
const observer = new Bun.SQL({ url, max: 1 });
// Warm two pooled connections first, as any earlier concurrent statement would.
await Promise.all([db.unsafe('select pg_sleep(0.1)'), db.unsafe('select pg_sleep(0.1)')]);
const unlockResults: unknown[] = [];
const original = db.unsafe.bind(db);
const spy: any = { unsafe: async (q: string, p?: unknown[]) => { const r = await original(q, p as any); if (q.includes('unlock')) unlockResults.push(r[0]); return r; } };
await withMigrationLock(spy, async () => {
	// A migration that issues two statements concurrently (e.g. Promise.all of index builds).
	await Promise.all([db.unsafe('select pg_sleep(0.2)'), db.unsafe('select pg_sleep(0.2)')]);
});
const held = await observer.unsafe("SELECT pid, granted FROM pg_locks WHERE locktype = 'advisory' AND objid = 42424242");
console.log('pg_advisory_unlock result:', JSON.stringify(unlockResults), '| advisory lock still held after withMigrationLock returned:', JSON.stringify(held));
await db.close(); await observer.close();
