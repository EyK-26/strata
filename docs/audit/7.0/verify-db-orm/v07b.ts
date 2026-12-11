// DBO-07 fix estimate: emulate "skip structuredClone for primitives" by wrapping the global (snapshotAttributes calls it).
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Order extends defineModel({ table: 'orders', fields: { id: field.number(), a: field.string(), b: field.number(), c: field.string(), d: field.number(), e: field.string(), f: field.number(), g: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
}
const N = 20000;
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Order] });
const orig = globalThis.structuredClone;
const best = async (fn: () => Promise<unknown>) => { let m = Infinity; for (let i = 0; i < 3; i++) { const t = performance.now(); await fn(); m = Math.min(m, performance.now() - t); } return m; };
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE orders (id INTEGER PRIMARY KEY, a TEXT, b INT, c TEXT, d INT, e TEXT, f INT, g TEXT)', params: [] });
	await db.execute({ text: `WITH RECURSIVE s(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM s WHERE x < ${N}) INSERT INTO orders SELECT x, 'a'||x, x, 'c'||x, x, 'e'||x, x, 'g'||x FROM s`, params: [] });
	const repo = db.model(Order).repository();
	const tRepo = await best(() => repo.findAll());
	const tModel = await best(() => db.model(Order).query().get());
	(globalThis as any).structuredClone = (v: any, o?: any) => (v === null || typeof v !== 'object' ? v : orig(v, o));
	const tSkip = await best(() => db.model(Order).query().get());
	(globalThis as any).structuredClone = orig;
	console.log(`${N} rows: repository ${tRepo.toFixed(0)} ms | model get ${tModel.toFixed(0)} ms | model get with primitive clone skipped ${tSkip.toFixed(0)} ms`);
});
await a.close();
