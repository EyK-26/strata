// Query counts for nested and polymorphic eager loads (expect a constant number of queries).
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class User extends defineModel({ table: 'users', fields: { id: field.number(), name: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
	posts() { return this.hasMany(Post, 'user_id'); }
	roles() { return this.belongsToMany(Role, 'role_user', 'user_id', 'role_id'); }
	avatar() { return this.morphOne(Image, 'imageable'); }
}
class Post extends defineModel({ table: 'posts', fields: { id: field.number(), user_id: field.number(), title: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
	comments() { return this.hasMany(Comment, 'post_id'); }
	author() { return this.belongsTo(User, 'user_id'); }
	images() { return this.morphMany(Image, 'imageable'); }
}
class Comment extends defineModel({ table: 'comments', fields: { id: field.number(), post_id: field.number(), body: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
	post() { return this.belongsTo(Post, 'post_id'); }
}
class Role extends defineModel({ table: 'roles', fields: { id: field.number(), name: field.string() } }) { static $guarded = [] as const; static $timestamps = false; }
class Image extends defineModel({ table: 'images', fields: { id: field.number(), imageable_type: field.string(), imageable_id: field.number(), url: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
	imageable() { return this.morphTo({ User, Post }, 'imageable'); }
}
let q = 0;
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [User, Post, Comment, Role, Image] }, () => q++);
await a.run(async (db) => {
	const ddl = ['CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)', 'CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INT, title TEXT)', 'CREATE TABLE comments (id INTEGER PRIMARY KEY, post_id INT, body TEXT)',
		'CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT)', 'CREATE TABLE role_user (user_id INT, role_id INT)', 'CREATE TABLE images (id INTEGER PRIMARY KEY, imageable_type TEXT, imageable_id INT, url TEXT)'];
	for (const t of ddl) await db.execute({ text: t, params: [] });
	for (let u = 1; u <= 20; u++) {
		await db.execute({ text: 'INSERT INTO users VALUES (?, ?)', params: [u, `u${u}`] });
		await db.execute({ text: 'INSERT INTO role_user VALUES (?, ?)', params: [u, (u % 3) + 1] });
		await db.execute({ text: "INSERT INTO images (imageable_type, imageable_id, url) VALUES ('User', ?, 'a')", params: [u] });
		for (let p = 0; p < 3; p++) {
			const pid = u * 10 + p;
			await db.execute({ text: 'INSERT INTO posts VALUES (?, ?, ?)', params: [pid, u, 't'] });
			await db.execute({ text: "INSERT INTO images (imageable_type, imageable_id, url) VALUES ('Post', ?, 'b')", params: [pid] });
			for (let c = 0; c < 2; c++) await db.execute({ text: 'INSERT INTO comments (post_id, body) VALUES (?, ?)', params: [pid, 'c'] });
		}
	}
	for (const r of [1, 2, 3]) await db.execute({ text: 'INSERT INTO roles VALUES (?, ?)', params: [r, `r${r}`] });
	const count = async (label: string, fn: () => Promise<unknown>) => { q = 0; await fn(); console.log(`${label.padEnd(64)} ${q} queries`); };
	await count("users.with('posts.comments', 'roles', 'avatar') (20 users)", () => db.model(User).query().with('posts.comments', 'roles', 'avatar').get());
	await count("images.with('imageable') morphTo over 2 types (80 images)", () => db.model(Image).query().with('imageable').get());
	await count("images.with('imageable.posts') nested across morph types", () => db.model(Image).query().with('imageable.posts' as any).get().catch((e) => console.log('  ->', e.message)));
	await count("comments.with('post.author.roles') 120 comments", () => db.model(Comment).query().with('post.author.roles').get());
	await count('users.withCount(posts)', () => db.model(User).query().withCount('posts').get());
	await count("loop: for each of 20 users, user.load('posts')", async () => { const users = await db.model(User).query().get(); for (const u of users) await u.load('posts'); });
});
await a.close();
