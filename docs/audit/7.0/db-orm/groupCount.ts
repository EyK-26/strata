// count()/paginate() with groupBy return the size of the first group; having is ignored by the count.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Sale extends defineModel({ table: 'sales', fields: { id: field.number(), region: field.string(), amount: field.number() } }) {
	static $guarded = [] as const; static $timestamps = false;
}
const sql: string[] = [];
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Sale] }, (s) => sql.push(s.text));
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE sales (id INTEGER PRIMARY KEY, region TEXT, amount INT)', params: [] });
	await db.execute({ text: "INSERT INTO sales (region, amount) VALUES ('eu',1),('us',1),('us',1),('us',1),('apac',1),('apac',1)", params: [] });
	const q = () => db.model(Sale).query().groupBy('region');
	console.log('rows:', 6, 'groups:', 3);
	console.log('groupBy(region).count()            ->', await q().count());
	console.log('groupBy(region).having(...).count() ->', await q().having({ region: { ne: 'apac' } }).count());
	const page = await q().paginate({ page: 1, perPage: 2 });
	console.log('groupBy(region).paginate meta       ->', page.meta);
});
console.log(sql.filter((s) => s.includes('COUNT')).join('\n'));
await a.close();
