// hasMany().save(newModel) sets the foreign key, then save() mass-assigns it away when the FK is not fillable.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Post extends defineModel({ table: 'posts', fields: { id: field.number(), title: field.string() } }) {
	static $fillable = ['title'] as const; static $timestamps = false;
	comments() { return this.hasMany(Comment, 'post_id'); }
}
class Comment extends defineModel({ table: 'comments', fields: { id: field.number(), post_id: field.nullable(field.number()), body: field.string() } }) {
	static $fillable = ['body'] as const; static $timestamps = false;
}
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Post, Comment] });
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT)', params: [] });
	await db.execute({ text: 'CREATE TABLE comments (id INTEGER PRIMARY KEY, post_id INT, body TEXT)', params: [] });
	const post = await db.model(Post).create({ title: 'p' });
	const viaCreate = await post.comments().create({ body: 'via create()' });
	const draft = db.model(Comment).newRecord({ body: 'via save(model)' } as any);
	const viaSave = await post.comments().save(draft);
	console.log(await db.execute({ text: 'SELECT * FROM comments', params: [] }));
});
await a.close();
