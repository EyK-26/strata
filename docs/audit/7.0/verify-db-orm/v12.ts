// DBO-12 on SQLite (text-backed JSON): string values written through the cast.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Setting extends defineModel({ table: 'settings', fields: { id: field.number(), value: field.json<unknown>() } }) {
	static $guarded = [] as const; static $timestamps = false;
}
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Setting] });
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE settings (id INTEGER PRIMARY KEY, value TEXT)', params: [] });
	console.log('casts:', JSON.stringify((Setting as any).$casts));
	for (const [id, value] of [[1, { a: 1 }], [2, '123'], [3, 'dark']] as const) {
		try { const m = await db.model(Setting).create({ id, value } as any); console.log(`create(${JSON.stringify(value)}) -> in memory`, JSON.stringify(m.get('value'))); }
		catch (e) { console.log(`create(${JSON.stringify(value)}) -> REJECTED`, (e as Error).message); }
	}
	console.log('stored text:', JSON.stringify(await db.execute({ text: 'SELECT id, value FROM settings', params: [] })));
	try { console.log('get() ->', JSON.stringify((await db.model(Setting).query().get()).map((m) => m.get('value')))); } catch (e) { console.log('get() -> REJECTED', (e as Error).message); }
});
await a.close();
