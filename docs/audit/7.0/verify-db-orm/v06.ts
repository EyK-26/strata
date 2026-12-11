// DBO-06 verification: chunk() paths; especially chunk() with NO orderBy (the default for class models).
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { SQL } from 'bun';
import { app } from './harness.ts';
const URL = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_orm';
class Job extends defineModel({ table: 'v_jobs', fields: { id: field.number(), status: field.string(), priority: field.number() } }) {
	static $guarded = [] as const; static $timestamps = false;
}
const N = 2000;
const raw = new SQL(URL);
const reset = () => raw.unsafe(`DROP TABLE IF EXISTS v_jobs; CREATE TABLE v_jobs (id serial primary key, status text, priority int);
  INSERT INTO v_jobs (status, priority) SELECT 'pending', g % 10 FROM generate_series(1, ${N}) g;`);
const sql: string[] = [];
const a = await app({ default: 'db', connections: { db: { driver: 'pgsql', url: URL, max: 2 } }, models: [Job] }, (s) => sql.push(s.text));
await a.run(async (db) => {
	const repo = db.model(Job).repository();
	const runs: Array<[string, (cb: (ids: number[]) => Promise<void>) => Promise<void>]> = [
		['repository().query().where(pending).chunk  (no orderBy)', (cb) => repo.query().where({ status: 'pending' }).chunk(100, async (rows) => cb(rows.map((r) => r.id)))],
		['repository().query().where(pending).orderBy(id).chunk', (cb) => repo.query().where({ status: 'pending' }).orderBy({ id: 'asc' } as any).chunk(100, async (rows) => cb(rows.map((r) => r.id)))],
		['repository().chunkById(where pending)', (cb) => repo.chunkById(100, async (rows) => cb(rows.map((r) => r.id)), { where: { status: 'pending' } } as any)],
		['model facade chunk (no filter possible)', (cb) => db.model(Job).chunk(100, async (models) => cb(models.map((m: any) => m.id)))],
	];
	for (const [label, run] of runs) {
		await reset(); sql.length = 0; let seen = 0;
		await run(async (ids) => { seen += ids.length; await repo.query().whereIn('id', ids).update({ status: 'done' }); });
		const left = Number((await raw.unsafe(`SELECT count(*)::int AS c FROM v_jobs WHERE status = 'pending'`))[0].c);
		const firstSelect = sql.find((s) => s.startsWith('SELECT'))!;
		const secondSelect = sql.filter((s) => s.startsWith('SELECT'))[1] ?? '';
		console.log(`${label.padEnd(58)} processed ${seen}/${N}, pending left ${left}\n   1st: ${firstSelect.replace(/"v_jobs"\./g, '')}\n   2nd: ${secondSelect.replace(/"v_jobs"\./g, '')}`);
	}
	console.log('ModelQuery has chunk/chunkById/lazy/each:', ['chunk', 'chunkById', 'lazy', 'lazyById', 'each', 'cursor'].map((m) => `${m}=${typeof (db.model(Job).query() as any)[m]}`).join(' '));
	console.log('RepositoryQuery has chunkById:', typeof (repo.query() as any).chunkById);
});
await a.close();
await raw.unsafe('DROP TABLE v_jobs'); await raw.close();
