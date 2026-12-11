// with()/has()/withCount() resolve relations by calling any zero-argument method of that name on a throwaway model.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Note extends defineModel({ table: 'notes', fields: { id: field.number(), body: field.nullable(field.string()), created_at: field.nullable(field.string()), updated_at: field.nullable(field.string()) } }) {
	static $fillable = ['body'] as const;
	preview() { return 'not a relation'; }
}
const sql: string[] = [];
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Note] }, (s) => sql.push(s.text));
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, created_at TEXT, updated_at TEXT)', params: [] });
	for (const include of ['preview', 'save', 'nope']) {
		sql.length = 0;
		try { await db.model(Note).query().with(include).get(); console.log(`with('${include}') ok`); }
		catch (e) { console.log(`with('${include}') -> ${(e as Error).constructor.name}: ${(e as Error).message}`); }
		await Bun.sleep(20);
		console.log('   SQL issued:', sql);
	}
	console.log('rows in notes:', await db.execute({ text: 'SELECT * FROM notes', params: [] }));
});
await a.close();
