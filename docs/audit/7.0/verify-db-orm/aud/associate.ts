// belongsTo().associate() writes the FK through the repository immediately; the model in memory keeps the old FK,
// updated_at is not touched, observers do not run, and a later save() of other edits does not include it.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { createServiceToken } from '/home/user/strata/src/core/contracts/token.ts';
import { service } from '/home/user/strata/src/core/contracts/services.ts';
import { app } from './harness.ts';
const OBS = createServiceToken<any>('audit.commentObserver');
const events: string[] = [];
class Post extends defineModel({ table: 'posts', fields: { id: field.number(), title: field.string() } }) { static $guarded = [] as const; static $timestamps = false; }
class Comment extends defineModel({ table: 'comments', fields: { id: field.number(), post_id: field.nullable(field.number()), body: field.string(), updated_at: field.nullable(field.string()) } }) {
	static $guarded = [] as const; static $observers = [OBS];
	post() { return this.belongsTo(Post, 'post_id'); }
}
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Post, Comment] }, undefined,
	[service(OBS, { lifetime: 'application', dependencies: [], create: () => ({ updating: () => { events.push('updating'); }, saved: () => { events.push('saved'); } }) })]);
await a.run(async (db) => {
	for (const t of ['CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT)', 'CREATE TABLE comments (id INTEGER PRIMARY KEY, post_id INT, body TEXT, updated_at TEXT)', "INSERT INTO posts VALUES (1,'one'),(2,'two')", "INSERT INTO comments VALUES (1, 1, 'c', NULL)"]) await db.execute({ text: t, params: [] });
	const c = await db.model(Comment).findOrFail(1);
	await c.post().associate({ id: 2 });
	console.log('in memory post_id:', c.get('post_id'), '| c.post().get():', ((await c.post().get()) as any)?.get('title'));
	console.log('db row:', (await db.execute({ text: 'SELECT * FROM comments', params: [] }))[0], '| observer events:', events);
});
await a.close();
