// DBO-16: does the floating promise from with('save') reject unhandled when the insert fails?
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Note extends defineModel({ table: 'notes', fields: { id: field.number(), body: field.string(), created_at: field.nullable(field.string()), updated_at: field.nullable(field.string()) } }) {
	static $fillable = ['body'] as const;
}
let unhandled = 0;
process.on('unhandledRejection', (r) => { unhandled++; console.log('unhandledRejection:', (r as Error)?.message); });
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Note] });
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, created_at TEXT, updated_at TEXT)', params: [] });
	try { await db.model(Note).query().with('save').get(); } catch (e) { console.log('with(save) ->', (e as Error).constructor.name); }
	await Bun.sleep(50);
});
await a.close();
console.log('unhandled rejections:', unhandled);
