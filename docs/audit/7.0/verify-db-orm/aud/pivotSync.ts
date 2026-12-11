// belongsToMany: sync() = detach-all (autocommit) + attach (own transaction): a failing attach loses every pivot row,
// and retained rows lose their pivot columns. Lazy reads load every pivot row and bind one parameter per related id.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { SQL } from 'bun';
import { app } from './harness.ts';
const URL = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_orm';
class Post extends defineModel({ table: 'p_posts', fields: { id: field.number(), title: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
	tags() { return this.belongsToMany(Tag, 'p_post_tag', 'post_id', 'tag_id'); }
}
class Tag extends defineModel({ table: 'p_tags', fields: { id: field.number(), name: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
	posts() { return this.belongsToMany(Post, 'p_post_tag', 'tag_id', 'post_id'); }
}
const raw = new SQL(URL);
await raw.unsafe(`DROP TABLE IF EXISTS p_post_tag; DROP TABLE IF EXISTS p_posts; DROP TABLE IF EXISTS p_tags;
CREATE TABLE p_posts (id serial primary key, title text); CREATE TABLE p_tags (id serial primary key, name text);
CREATE TABLE p_post_tag (post_id int not null references p_posts(id), tag_id int not null references p_tags(id), added_by text default 'alice', primary key (post_id, tag_id));
INSERT INTO p_posts (title) VALUES ('p1'); INSERT INTO p_tags (name) SELECT 't'||g FROM generate_series(1,3) g;
INSERT INTO p_post_tag (post_id, tag_id) VALUES (1,1),(1,2);`);
const a = await app({ default: 'db', connections: { db: { driver: 'pgsql', url: URL, max: 2 } }, models: [Post, Tag] });
await a.run(async (db) => {
	const post = await db.model(Post).findOrFail(1);
	console.log('before:', await raw.unsafe('SELECT * FROM p_post_tag ORDER BY tag_id'));
	try { await post.tags().sync([1, 2, 999]); } catch (e) { console.log('sync([1,2,999]) rejected:', (e as Error).message); }
	console.log('after failed sync:', await raw.unsafe('SELECT * FROM p_post_tag ORDER BY tag_id'));
	await raw.unsafe(`INSERT INTO p_post_tag (post_id, tag_id, added_by) VALUES (1,1,'bob'),(1,2,'bob')`);
	await post.tags().sync([1, 2, 3]);
	console.log('after sync([1,2,3]) (1 and 2 unchanged):', await raw.unsafe('SELECT * FROM p_post_tag ORDER BY tag_id'));
	// big pivot: one tag on 70k posts
	await raw.unsafe(`INSERT INTO p_posts (title) SELECT 'p'||g FROM generate_series(2, 70001) g; INSERT INTO p_post_tag (post_id, tag_id) SELECT g, 3 FROM generate_series(2, 70001) g;`);
	const tag = await db.model(Tag).findOrFail(3);
	try { console.log('tag.posts().count() ->', await tag.posts().count()); } catch (e) { console.log('tag.posts().count() on 70k pivot rows -> REJECTED:', (e as any).cause?.message ?? (e as Error).message); }
	try { console.log('tag.posts().limit(5).get() ->', ((await (tag.posts() as any).limit?.(5)?.get?.()) ?? 'no limit()')); } catch (e) { console.log('tag.posts().limit(5).get() -> REJECTED:', (e as any).cause?.message ?? (e as Error).message); }
	try { console.log('has(tags) count ->', await db.model(Post).query().has('tags').count()); } catch (e) { console.log('has() rejected', (e as Error).message); }
});
await a.close();
await raw.unsafe('DROP TABLE p_post_tag; DROP TABLE p_posts; DROP TABLE p_tags'); await raw.close();
