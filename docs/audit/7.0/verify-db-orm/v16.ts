// DBO-16: which zero-argument model methods with(name) runs on the throwaway model.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Note extends defineModel({ table: 'notes', fields: { id: field.number(), body: field.nullable(field.string()), deleted_at: field.nullable(field.string()) }, softDeletes: true }) {
	static $guarded = [] as const; static $timestamps = false;
}
const sql: string[] = [];
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Note] }, (s) => sql.push(s.text));
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, deleted_at TEXT)', params: [] });
	await db.execute({ text: "INSERT INTO notes (body) VALUES ('a'),('b')", params: [] });
	for (const name of ['delete', 'forceDelete', 'restore', 'save', 'toJSON', 'constructor']) {
		sql.length = 0;
		let outcome: string;
		try { await db.model(Note).query().with(name).get(); outcome = 'ok'; } catch (e) { outcome = `${(e as Error).constructor.name}: ${(e as Error).message.slice(0, 80)}`; }
		await Bun.sleep(20);
		console.log(`with('${name}') -> ${outcome}\n   writes: ${JSON.stringify(sql.filter((s) => !s.startsWith('SELECT')))}`);
	}
	console.log('rows:', JSON.stringify(await db.execute({ text: 'SELECT * FROM notes', params: [] })));
});
await a.close();
