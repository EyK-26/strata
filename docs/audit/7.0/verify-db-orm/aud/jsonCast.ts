// json cast: string-valued JSON documents are re-parsed on read and passed through raw on write.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { SQL } from 'bun';
import { app } from './harness.ts';
const URL = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_orm';
class Setting extends defineModel({ table: 'j_settings', fields: { id: field.number(), value: field.json<unknown>() } }) {
	static $guarded = [] as const; static $timestamps = false;
}
const raw = new SQL(URL);
await raw.unsafe(`DROP TABLE IF EXISTS j_settings; CREATE TABLE j_settings (id int primary key, value jsonb);
INSERT INTO j_settings VALUES (1, '{"a":1}'), (2, '"123"'), (3, '"hello"');`);
const a = await app({ default: 'db', connections: { db: { driver: 'pgsql', url: URL, max: 2 } }, models: [Setting] });
await a.run(async (db) => {
	const s = db.model(Setting);
	console.log('raw driver values:', (await db.execute({ text: 'SELECT id, value FROM j_settings ORDER BY id', params: [] })).map((r: any) => [r.id, r.value, typeof r.value]));
	const one = await s.find(1); console.log('id 1 ->', one?.get('value'));
	const two = await s.find(2); console.log('id 2 stored JSON string "123" ->', two?.get('value'), typeof two?.get('value'));
	try { const three = await s.find(3); console.log('id 3 ->', three?.get('value')); } catch (e) { console.log('id 3 stored JSON string "hello" -> find() REJECTED:', (e as Error).name, (e as Error).message); }
	try { await s.query().get(); } catch (e) { console.log('query().get() over the table -> REJECTED:', (e as Error).message); }
	try { await s.create({ id: 4, value: 'plain text' }); console.log('create json string ok'); } catch (e) { console.log('create({value:"plain text"}) -> REJECTED:', (e as Error).message, '|', String((e as any).cause?.message ?? '')); }
});
await a.close();
await raw.unsafe('DROP TABLE j_settings'); await raw.close();
