// chunk() silently switches between keyset (PK asc) and OFFSET paging; with OFFSET, rows whose filter column the
// callback changes are skipped, and each page rescans. Conditional update counts by streaming back every PK.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { SQL } from 'bun';
import { app } from './harness.ts';
const URL = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_orm';
class Job extends defineModel({ table: 'c_jobs', fields: { id: field.number(), status: field.string(), priority: field.number() } }) {
	static $guarded = [] as const; static $timestamps = false;
}
const N = 20000;
const raw = new SQL(URL);
const reset = () => raw.unsafe(`DROP TABLE IF EXISTS c_jobs; CREATE TABLE c_jobs (id serial primary key, status text, priority int);
  INSERT INTO c_jobs (status, priority) SELECT 'pending', g % 10 FROM generate_series(1, ${N}) g; CREATE INDEX ON c_jobs (priority, id);`);
const a = await app({ default: 'db', connections: { db: { driver: 'pgsql', url: URL, max: 2 } }, models: [Job] });
await a.run(async (db) => {
	const repo = db.model(Job).repository();
	for (const [label, order] of [['orderBy id asc (keyset path)', { id: 'asc' }], ['orderBy priority asc (OFFSET path)', { priority: 'asc' }]] as const) {
		await reset();
		let seen = 0; let pages = 0; const t = performance.now();
		await repo.query().where({ status: 'pending' }).orderBy(order as any).chunk(1000, async (rows) => {
			pages++; seen += rows.length;
			await repo.query().whereIn('id', rows.map((r) => r.id)).update({ status: 'done' });
		});
		const left = await repo.query().where({ status: 'pending' }).count();
		console.log(`${label.padEnd(36)} processed ${seen}/${N} in ${pages} pages, still pending: ${left}  (${(performance.now() - t).toFixed(0)} ms)`);
	}
	// conditional update of every row: RETURNING id streams all PKs back just to count them
	await reset();
	const big = 300000;
	await raw.unsafe(`INSERT INTO c_jobs (status, priority) SELECT 'pending', g % 10 FROM generate_series(1, ${big}) g`);
	const sqls: string[] = [];
	Bun.gc(true); const h0 = process.memoryUsage().heapUsed; let t = performance.now();
	const n = await repo.query().where({ status: 'pending' }).update({ status: 'archived' });
	const h1 = process.memoryUsage().heapUsed;
	console.log(`query().update() on ${n} rows: ${(performance.now() - t).toFixed(0)} ms, heap +${Math.round((h1 - h0) / 1e6)} MB before GC`);
	t = performance.now();
	await raw.unsafe(`UPDATE c_jobs SET status = 'pending'`);
	console.log(`raw UPDATE without RETURNING: ${(performance.now() - t).toFixed(0)} ms`);
});
await a.close();
await raw.unsafe('DROP TABLE c_jobs'); await raw.close();
