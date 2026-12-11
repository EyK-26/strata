// DBO-24: a pivot table named with a reserved word, through each belongsToMany read path.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Post extends defineModel({ table: 'posts', fields: { id: field.number(), title: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
	tags() { return this.belongsToMany(Tag, 'order', 'post_id', 'tag_id'); }
}
class Tag extends defineModel({ table: 'tags', fields: { id: field.number(), name: field.string() } }) { static $guarded = [] as const; static $timestamps = false; }
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Post, Tag] });
await a.run(async (db) => {
	for (const t of ['CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT)', 'CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT)', 'CREATE TABLE "order" (post_id INT, tag_id INT)', "INSERT INTO posts VALUES (1,'p')", "INSERT INTO tags VALUES (1,'t')", 'INSERT INTO "order" VALUES (1,1)']) await db.execute({ text: t, params: [] });
	const p = await db.model(Post).findOrFail(1);
	const tryIt = async (label: string, fn: () => Promise<unknown>) => { try { const r: any = await fn(); console.log(label, '-> ok', Array.isArray(r) ? r.length : typeof r); } catch (e) { console.log(label, '-> REJECTED', (e as any).cause?.message ?? (e as Error).message); } };
	await tryIt('post.tags().get()', () => p.tags().get());
	await tryIt("query().with('tags').get()", () => db.model(Post).query().with('tags').get());
	await tryIt("post.load('tags')", () => (p as any).load('tags'));
	await tryIt('post.tags().sync([1])', () => p.tags().sync([1]));
	const posts = db.model(Post).repository(); const tags = db.model(Tag).repository();
	await tryIt('repository loadBelongsToMany', async () => (posts as any).loadBelongsToMany(await posts.findAll(), 'tags', { type: 'belongsToMany', name: 'tags', pivotTable: 'order', foreignPivotKey: 'post_id', relatedPivotKey: 'tag_id', parentKey: 'id', relatedKey: 'id' }, tags));
});
await a.close();
