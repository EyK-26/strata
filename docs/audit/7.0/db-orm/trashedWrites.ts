import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Doc extends defineModel({ table: 'docs', fields: { id: field.number(), title: field.string(), deleted_at: field.nullable(field.string()) }, softDeletes: true }) {
	static $fillable = ['title'] as const; static $timestamps = false;
}
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Doc] });
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT, deleted_at TEXT)', params: [] });
	const d = await db.model(Doc).create({ title: 'a' });
	console.log('delete() ->', await d.delete(), '| in-memory after delete: exists', d.$exists, 'deleted_at', d.get('deleted_at'));
	const trashed = await db.model(Doc).withTrashed().findOrFail(d.id);
	try { await trashed.update({ title: 'edited while trashed' }); console.log('update trashed ok'); } catch (e) { console.log('withTrashed().find() then update() -> REJECTED:', (e as Error).message); }
	const e = await db.model(Doc).create({ title: 'b' });
	await e.forceDelete();
	console.log('after forceDelete(): exists', e.$exists);
	try { e.set('title', 'x'); await e.save(); } catch (err) { console.log('save() after forceDelete -> REJECTED:', (err as Error).message); }
});
await a.close();
