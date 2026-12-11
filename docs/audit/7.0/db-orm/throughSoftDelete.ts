// hasManyThrough ignores the intermediate model's soft deletes (lazy, eager and whereHas).
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Country extends defineModel({ table: 'countries', fields: { id: field.number(), name: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
	posts() { return this.hasManyThrough(Post, User, 'country_id', 'user_id'); }
}
class User extends defineModel({ table: 'users', fields: { id: field.number(), country_id: field.number(), deleted_at: field.nullable(field.string()) }, softDeletes: true }) {
	static $guarded = [] as const; static $timestamps = false;
}
class Post extends defineModel({ table: 'posts', fields: { id: field.number(), user_id: field.number(), title: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
}
const sql: string[] = [];
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Country, User, Post] }, (s) => sql.push(s.text));
await a.run(async (db) => {
	for (const t of ['CREATE TABLE countries (id INTEGER PRIMARY KEY, name TEXT)', 'CREATE TABLE users (id INTEGER PRIMARY KEY, country_id INT, deleted_at TEXT)', 'CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INT, title TEXT)',
		"INSERT INTO countries VALUES (1, 'NL')", "INSERT INTO users VALUES (1, 1, NULL), (2, 1, '2026-01-01')", "INSERT INTO posts VALUES (1, 1, 'by live user'), (2, 2, 'by soft-deleted user')"]) await db.execute({ text: t, params: [] });
	console.log('live users in NL:', await db.model(User).query().where({ country_id: 1 }).count());
	const nl = await db.model(Country).findOrFail(1);
	console.log('lazy posts():', ((await nl.posts().get()) as any[]).map((p) => p.get('title')));
	const eager = await db.model(Country).query().with('posts').get();
	console.log('eager with(posts):', (eager[0]!.loaded('posts') as any[]).map((p) => p.get('title')));
	console.log('withCount(posts):', (await db.model(Country).query().withCount('posts').first())?.get('posts_count' as any));
});
console.log(sql.filter((s) => s.includes('JOIN')).join('\n'));
await a.close();
