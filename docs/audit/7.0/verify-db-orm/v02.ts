// DBO-02 verification: save() create path filters trusted attributes; newRecord(untrusted) relies on that filter.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Post extends defineModel({ table: 'posts', fields: { id: field.number(), title: field.string(), owner_id: field.nullable(field.number()), is_admin: field.nullable(field.number()) } }) {
	static $fillable = ['title'] as const; static $timestamps = false;
}
class Plain extends defineModel({ table: 'plain', fields: { id: field.number(), title: field.string() } }) {
	static $timestamps = false; // neither $fillable nor $guarded
}
const sql: string[] = [];
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Post, Plain] }, (s) => sql.push(s.text));
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT, owner_id INT, is_admin INT)', params: [] });
	await db.execute({ text: 'CREATE TABLE plain (id INTEGER PRIMARY KEY, title TEXT)', params: [] });
	const p = db.model(Post).newRecord({}); p.set('title', 't'); p.set('owner_id', 42); await p.save();
	console.log('A new+set(owner_id)+save ->', JSON.stringify(p.toObject()));
	const untrusted = JSON.parse('{"title":"u","is_admin":1}');
	const u = db.model(Post).newRecord(untrusted);
	console.log('B newRecord(untrusted) in memory ->', JSON.stringify(u.toObject()));
	await u.save();
	console.log('B after save (filter is the only guard) ->', JSON.stringify(u.toObject()));
	const f = db.model(Post).newRecord({}); f.fill(untrusted);
	console.log('C fill(untrusted) in memory ->', JSON.stringify(f.toObject()));
	try { const n = db.model(Plain).newRecord({}); n.set('title', 'x'); await n.save(); console.log('D plain new+set+save ->', JSON.stringify(n.toObject())); }
	catch (e) { console.log('D plain (no $fillable/$guarded) new+set+save -> REJECTED', (e as Error).message); }
	try { const c = await db.model(Plain).create({ title: 'y' } as any); console.log('E plain create ->', JSON.stringify(c.toObject())); }
	catch (e) { console.log('E plain create -> REJECTED', (e as Error).message); }
	const g = await db.model(Post).firstOrCreate({ owner_id: 9 } as any, { title: 'foc' } as any);
	console.log('F firstOrCreate({owner_id:9}) ->', JSON.stringify(g.toObject()));
});
console.log(sql.filter((s) => s.startsWith('INSERT')).join('\n'));
await a.close();
