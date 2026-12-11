// Per-operation framework overhead on SQLite memory (isolates CPU cost from network).
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Note extends defineModel({ table: 'notes', fields: { id: field.number(), body: field.string(), user_id: field.number() } }) {
	static $guarded = [] as const; static $timestamps = false;
}
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Note] });
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, user_id INT)', params: [] });
	await db.execute({ text: "WITH RECURSIVE g(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM g WHERE x < 10000) INSERT INTO notes SELECT x, 'body '||x, x % 100 FROM g", params: [] });
	const N = 5000;
	const bench = async (label: string, fn: (i: number) => Promise<unknown>) => {
		for (let i = 0; i < 200; i++) await fn(i + 1);
		const t = performance.now(); for (let i = 0; i < N; i++) await fn((i % 10000) + 1);
		console.log(`${label.padEnd(44)} ${((performance.now() - t) * 1000 / N).toFixed(1).padStart(7)} us/op`);
	};
	await bench('session.execute SELECT by id (baseline)', (i) => db.execute({ text: 'SELECT * FROM notes WHERE id = ? LIMIT 1', params: [i] }));
	await bench('repository().findById(id)', (i) => db.model(Note).repository().findById(i));
	await bench('model.find(id)', (i) => db.model(Note).find(i));
	await bench('model.query().where({id}).first()', (i) => db.model(Note).query().where({ id: i }).first());
	await bench('session.execute UPDATE by id (baseline)', (i) => db.execute({ text: 'UPDATE notes SET body = ? WHERE id = ?', params: ['x' + i, i] }));
	const models = await db.model(Note).query().limit(5000).get();
	let k = 0;
	await bench('model.update({body}) (loaded model)', async (i) => { const m = models[k++ % models.length]!; return m.update({ body: 'y' + i }); });
	await bench('session.execute INSERT (baseline)', (i) => db.execute({ text: 'INSERT INTO notes (body, user_id) VALUES (?, ?)', params: ['n', i] }));
	await bench('model.create({...})', (i) => db.model(Note).create({ body: 'n', user_id: i }));
});
await a.close();
