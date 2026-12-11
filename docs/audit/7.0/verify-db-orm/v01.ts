// DBO-01 reach: framework-built predicates with an undefined key (unsaved parent, unset FK) and operator objects.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Post extends defineModel({ table: 'posts', fields: { id: field.number(), owner_id: field.number() } }) {
	static $guarded = [] as const; static $timestamps = false;
	comments() { return this.hasMany(Comment, 'post_id'); }
	latest() { return this.hasOne(Comment, 'post_id'); }
}
class Comment extends defineModel({ table: 'comments', fields: { id: field.number(), post_id: field.nullable(field.number()), body: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
	post() { return this.belongsTo(Post, 'post_id'); }
}
const sql: string[] = [];
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Post, Comment] }, (s) => sql.push(`${s.text} ${JSON.stringify(s.params)}`));
await a.run(async (db) => {
	for (const t of ['CREATE TABLE posts (id INTEGER PRIMARY KEY, owner_id INT)', 'CREATE TABLE comments (id INTEGER PRIMARY KEY, post_id INT, body TEXT)',
		'INSERT INTO posts VALUES (1, 100), (2, 200)', "INSERT INTO comments VALUES (1, 1, 'on post 1'), (2, 2, 'on post 2')"]) await db.execute({ text: t, params: [] });
	const show = async (label: string, fn: () => Promise<unknown>) => { sql.length = 0; let r: unknown; try { r = await fn(); } catch (e) { r = `REJECTED ${(e as Error).message}`; } console.log(label.padEnd(52), JSON.stringify(r), '|', sql.at(-1)); };
	const draft = db.model(Post).newRecord({ owner_id: 300 });
	await show('unsaved post.comments().get()', async () => (await draft.comments().get()).map((m: any) => m.id));
	await show('unsaved post.comments().count()', () => draft.comments().count());
	await show('unsaved post.latest().get()', async () => ((await draft.latest().get()) as any)?.id);
	const orphan = db.model(Comment).newRecord({ body: 'x' });
	await show('comment without post_id: post().get()', async () => ((await orphan.post().get()) as any)?.id);
	await show('where({owner_id: {eq: undefined}}).get()', async () => (await db.model(Post).where({ owner_id: { eq: undefined } } as any).get()).map((m) => m.id));
	await show('where({owner_id: {in: undefined}}).count()', () => db.model(Post).where({ owner_id: { in: undefined } } as any).count());
});
await a.close();
