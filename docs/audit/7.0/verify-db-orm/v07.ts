// DBO-07 verification by mechanism: count structuredClone calls per hydrated row and time model get() vs repository findAll (SQLite :memory:).
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Order extends defineModel({ table: 'orders', fields: { id: field.number(), a: field.string(), b: field.number(), c: field.string(), d: field.number(), e: field.string(), f: field.number(), g: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
}
const N = 20000;
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Order] });
const orig = globalThis.structuredClone; let clones = 0;
(globalThis as any).structuredClone = (v: any, o?: any) => { clones++; return orig(v, o); };
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE orders (id INTEGER PRIMARY KEY, a TEXT, b INT, c TEXT, d INT, e TEXT, f INT, g TEXT)', params: [] });
	await db.execute({ text: `WITH RECURSIVE s(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM s WHERE x < ${N}) INSERT INTO orders SELECT x, 'a'||x, x, 'c'||x, x, 'e'||x, x, 'g'||x FROM s`, params: [] });
	const repo = db.model(Order).repository();
	for (let i = 0; i < 2; i++) { await repo.findAll(); await db.model(Order).query().get(); }
	clones = 0; let t = performance.now(); const raw = await db.execute({ text: 'SELECT * FROM orders', params: [] }); const tRaw = performance.now() - t; const cRaw = clones;
	clones = 0; t = performance.now(); await repo.findAll(); const tRepo = performance.now() - t; const cRepo = clones;
	clones = 0; t = performance.now(); const models = await db.model(Order).query().get(); const tModel = performance.now() - t; const cModel = clones;
	console.log(`rows ${N} (8 cols)`);
	console.log(`raw execute        ${tRaw.toFixed(0)} ms, structuredClone calls ${cRaw}`);
	console.log(`repository findAll ${tRepo.toFixed(0)} ms, structuredClone calls ${cRepo}`);
	console.log(`model query().get  ${tModel.toFixed(0)} ms, structuredClone calls ${cModel} (= ${(cModel / N).toFixed(1)} per row, ${(cModel / N / 8).toFixed(1)} per attribute)`);
	(globalThis as any).structuredClone = orig;
	t = performance.now(); await db.model(Order).query().get(); const tModel2 = performance.now() - t;
	console.log(`model get without the counting wrapper ${tModel2.toFixed(0)} ms -> ${(tModel2 / tRepo).toFixed(1)}x repository`);
	void raw; void models;
});
await a.close();
