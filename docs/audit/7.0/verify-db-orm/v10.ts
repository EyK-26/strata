// DBO-10 on Postgres with a realistic grouped projection
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { SQL } from 'bun';
import { app } from './harness.ts';
const URL = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_orm';
class Sale extends defineModel({ table: 'v_sales', fields: { id: field.number(), region: field.string(), amount: field.number() } }) {
	static $guarded = [] as const; static $timestamps = false;
}
const raw = new SQL(URL);
await raw.unsafe(`DROP TABLE IF EXISTS v_sales; CREATE TABLE v_sales (id serial primary key, region text, amount int);
 INSERT INTO v_sales (region, amount) VALUES ('eu',1),('us',1),('us',1),('us',1),('apac',1),('apac',1);`);
const a = await app({ default: 'db', connections: { db: { driver: 'pgsql', url: URL, max: 2 } }, models: [Sale] });
await a.run(async (db) => {
	const repo = db.model(Sale).repository();
	const q = () => repo.query().select(['region'] as any).groupBy('region' as any);
	try { console.log('pg repo grouped count ->', await q().count()); } catch (e) { console.log('pg count REJECTED', (e as Error).message); }
	try { const p = await q().orderBy({ region: 'asc' } as any).paginate({ page: 1, perPage: 2 }); console.log('pg repo grouped paginate rows', p.data.length, 'meta', JSON.stringify(p.meta)); } catch (e) { console.log('pg paginate REJECTED', (e as Error).message, (e as any).cause?.message); }
	try { console.log('pg model query grouped get ->', (await db.model(Sale).query().groupBy('region').get()).length); } catch (e) { console.log('pg model query groupBy get REJECTED:', (e as any).cause?.message ?? (e as Error).message); }
});
await a.close(); await raw.unsafe('DROP TABLE v_sales'); await raw.close();
