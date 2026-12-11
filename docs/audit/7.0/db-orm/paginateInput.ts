// paginate() does not validate page/perPage (request input commonly flows here).
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Item extends defineModel({ table: 'items', fields: { id: field.number(), name: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
}
const sql: string[] = [];
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Item] }, (s) => sql.push(`${s.text} ${JSON.stringify(s.params)}`));
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)', params: [] });
	await db.execute({ text: "WITH RECURSIVE g(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM g WHERE x < 100) INSERT INTO items SELECT x, 'n'||x FROM g", params: [] });
	for (const opts of [{ page: 0, perPage: 10 }, { page: -3, perPage: 10 }, { page: 1, perPage: 0 }, { page: 1, perPage: 1e9 }, { page: 1.5, perPage: 10 }, { page: Number('abc'), perPage: 10 }]) {
		sql.length = 0;
		try { const r = await db.model(Item).query().paginate(opts); console.log(JSON.stringify(opts).padEnd(30), '-> rows', r.data.length, 'meta', JSON.stringify(r.meta), '|', sql.at(-1)); }
		catch (e) { console.log(JSON.stringify(opts).padEnd(30), '-> REJECTED', (e as Error).message, '|', String((e as any).cause?.message ?? '')); }
	}
});
await a.close();
