// DBO: save() of a new model applies mass assignment to attributes set by trusted code (set(), observers, firstOrNew where)
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Post extends defineModel({ table: 'posts', fields: { id: field.number(), title: field.string(), owner_id: field.number() } }) {
	static $fillable = ['title'] as const;
	static $timestamps = false;
}
const sql: string[] = [];
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Post] }, (s) => sql.push(`${s.text} ${JSON.stringify(s.params)}`));
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT, owner_id INTEGER)', params: [] });
	const posts = db.model(Post);
	// 1. trusted code sets a guarded attribute explicitly, then saves a new model
	const p = posts.newRecord({});
	p.set('title', 'hello');
	p.set('owner_id', 42);
	await p.save();
	console.log('new+set+save ->', p.toObject());
	// 2. firstOrNew with the owner in the where clause, then save
	const q = await posts.firstOrNew({ owner_id: 7, title: 'x' } as any);
	console.log('firstOrNew in memory ->', q.toObject());
	await q.save();
	console.log('firstOrNew after save ->', q.toObject());
	// 3. existing model: set + save writes the guarded column
	p.set('owner_id', 99);
	await p.save();
	console.log('existing set+save ->', p.toObject());
	console.log(await db.execute({ text: 'SELECT * FROM posts', params: [] }));
});
console.log(sql.filter((s) => s.startsWith('INSERT') || s.startsWith('UPDATE')).join('\n'));
await a.close();
