// DBO-18: associate() on a model that is not saved yet.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Post extends defineModel({ table: 'posts', fields: { id: field.number(), title: field.string() } }) { static $guarded = [] as const; static $timestamps = false; }
class Comment extends defineModel({ table: 'comments', fields: { id: field.number(), post_id: field.nullable(field.number()), body: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
	post() { return this.belongsTo(Post, 'post_id'); }
}
const sql: string[] = [];
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Post, Comment] }, (s) => sql.push(`${s.text} ${JSON.stringify(s.params)}`));
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT)', params: [] });
	await db.execute({ text: 'CREATE TABLE comments (id INTEGER PRIMARY KEY, post_id INT, body TEXT)', params: [] });
	const p = await db.model(Post).create({ title: 'p' });
	const c = db.model(Comment).newRecord({ body: 'draft' });
	sql.length = 0;
	try { await c.post().associate(p); console.log('associate on unsaved comment -> resolved'); } catch (e) { console.log('associate on unsaved -> REJECTED', (e as Error).message); }
	console.log('SQL:', sql);
	await c.save();
	console.log('after save:', JSON.stringify(await db.execute({ text: 'SELECT * FROM comments', params: [] })));
});
await a.close();
