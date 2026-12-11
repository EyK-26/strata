// with(hasOne) loads and hydrates every child of every parent, then keeps the first.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class User extends defineModel({ table: 'users', fields: { id: field.number(), name: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
	latestOrder() { return this.hasOne(Order, 'user_id').orderBy({ id: 'desc' }); }
}
class Order extends defineModel({ table: 'orders', fields: { id: field.number(), user_id: field.number() } }) { static $guarded = [] as const; static $timestamps = false; }
const sql: string[] = []; let rowsRead = 0;
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [User, Order] }, (s) => sql.push(s.text));
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)', params: [] });
	await db.execute({ text: 'CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INT)', params: [] });
	await db.execute({ text: "WITH RECURSIVE g(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM g WHERE x < 50) INSERT INTO users SELECT x, 'u'||x FROM g", params: [] });
	await db.execute({ text: 'WITH RECURSIVE g(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM g WHERE x < 100000) INSERT INTO orders (user_id) SELECT (x % 50) + 1 FROM g', params: [] });
	sql.length = 0;
	const t = performance.now();
	const users = await db.model(User).query().with('latestOrder').get();
	console.log(`50 users with('latestOrder'): ${(performance.now() - t).toFixed(0)} ms; first latest id:`, (users[0]!.loaded('latestOrder') as any)?.id);
	console.log(sql.join('\n'));
	const t2 = performance.now();
	const rows = await db.execute({ text: 'SELECT * FROM (SELECT o.*, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY id DESC) rn FROM orders o WHERE user_id IN (SELECT id FROM users)) WHERE rn = 1', params: [] });
	console.log(`windowed equivalent: ${rows.length} rows in ${(performance.now() - t2).toFixed(0)} ms`);
});
await a.close();
