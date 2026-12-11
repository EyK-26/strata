// Eager loading binds one placeholder per parent key: large parent sets exceed driver parameter limits.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { SQL } from 'bun';
import { app } from './harness.ts';
const URL = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_orm';
class Author extends defineModel({ table: 'in_authors', fields: { id: field.number(), name: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
	books() { return this.hasMany(Book, 'author_id'); }
}
class Book extends defineModel({ table: 'in_books', fields: { id: field.number(), author_id: field.number(), title: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
}
const N = Number(process.argv[2] ?? 70000);
const raw = new SQL(URL);
await raw.unsafe(`DROP TABLE IF EXISTS in_books; DROP TABLE IF EXISTS in_authors;
CREATE TABLE in_authors (id serial primary key, name text); CREATE TABLE in_books (id serial primary key, author_id int, title text);
INSERT INTO in_authors (name) SELECT 'a'||g FROM generate_series(1, ${N}) g; INSERT INTO in_books (author_id, title) SELECT g, 't'||g FROM generate_series(1, ${N}) g;`);
const a = await app({ default: 'db', connections: { db: { driver: 'pgsql', url: URL, max: 2 } }, models: [Author, Book] });
await a.run(async (db) => {
	try {
		const rows = await db.model(Author).query().with('books').get();
		console.log('pgsql with(books) over', N, 'parents ->', rows.length, 'models');
	} catch (e) { console.log('pgsql with(books) over', N, 'parents -> REJECTED:', (e as Error).message, '|', String((e as any).cause?.message ?? '')); }
	try {
		const ids = Array.from({ length: N }, (_, i) => i + 1);
		const rows = await db.model(Author).query().whereIn('id', ids).count();
		console.log('pgsql whereIn(', N, 'ids).count() ->', rows);
	} catch (e) { console.log('pgsql whereIn(', N, 'ids) -> REJECTED:', (e as Error).message, '|', String((e as any).cause?.message ?? '')); }
});
await a.close();
await raw.unsafe('DROP TABLE in_books; DROP TABLE in_authors');
await raw.close();
// SQLite
const s = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Author, Book] });
await s.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE in_authors (id INTEGER PRIMARY KEY, name TEXT)', params: [] });
	await db.execute({ text: 'CREATE TABLE in_books (id INTEGER PRIMARY KEY, author_id INT, title TEXT)', params: [] });
	await db.execute({ text: `WITH RECURSIVE g(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM g WHERE x < ${N}) INSERT INTO in_authors (id, name) SELECT x, 'a'||x FROM g`, params: [] });
	await db.execute({ text: `INSERT INTO in_books (author_id, title) SELECT id, 't'||id FROM in_authors`, params: [] });
	try {
		const rows = await db.model(Author).query().with('books').get();
		console.log('sqlite with(books) over', N, 'parents ->', rows.length);
	} catch (e) { console.log('sqlite with(books) over', N, 'parents -> REJECTED:', (e as Error).message, '|', String((e as any).cause?.message ?? '')); }
});
await s.close();
