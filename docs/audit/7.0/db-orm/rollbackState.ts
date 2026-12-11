import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Note extends defineModel({ table: 'notes', fields: { id: field.number(), body: field.string() } }) { static $fillable = ['body'] as const; static $timestamps = false; }
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Note] });
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)', params: [] });
	const n = await db.model(Note).create({ body: 'before' });
	let inner: any;
	try {
		await db.transaction(async (tx) => {
			const m = await tx.model(Note).findOrFail(n.id);
			await m.update({ body: 'inside' });
			inner = m;
			throw new Error('rollback');
		});
	} catch {}
	console.log('db after rollback:', (await db.model(Note).findOrFail(n.id)).get('body'), '| in-memory tx model after rollback:', inner.get('body'), 'original restored?');
	try { await inner.update({ body: 'reuse' }); } catch (e) { console.log('reusing tx model after the transaction ->', (e as Error).message); }
});
await a.close();
