import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Note extends defineModel({ table: 'notes', fields: { id: field.number(), body: field.string(), user_id: field.number() } }) { static $guarded = [] as const; static $timestamps = false; }
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Note] });
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, user_id INT)', params: [] });
	await db.execute({ text: "WITH RECURSIVE g(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM g WHERE x < 2000) INSERT INTO notes SELECT x, 'body '||x, x % 100 FROM g", params: [] });
	const models = await db.model(Note).query().get();
	for (let r = 0; r < 10; r++) for (const m of models) { await m.update({ body: 'z' + r }); await db.model(Note).find(m.id); }
});
await a.close();
