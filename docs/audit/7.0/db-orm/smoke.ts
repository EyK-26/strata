import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Note extends defineModel({ table: 'notes', fields: { id: field.number(), body: field.string() } }) {
	static $fillable = ['body'] as const;
	static $timestamps = false;
}
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Note] }, (s) => console.log('SQL', s.text, s.params));
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)', params: [] });
	const n = await db.model(Note).create({ body: 'x' });
	console.log(n.toObject(), await db.model(Note).query().get());
});
await a.close();
