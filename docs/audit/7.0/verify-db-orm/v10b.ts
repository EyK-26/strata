// DBO-10 realistic Postgres case: join + groupBy(primary key) to de-duplicate, then paginate.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { SQL } from 'bun';
import { app } from './harness.ts';
const URL = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_orm';
class User extends defineModel({ table: 'v_users', fields: { id: field.number(), name: field.string() } }) { static $guarded = [] as const; static $timestamps = false; }
const raw = new SQL(URL);
await raw.unsafe(`DROP TABLE IF EXISTS v_orders; DROP TABLE IF EXISTS v_users; CREATE TABLE v_users (id serial primary key, name text);
 CREATE TABLE v_orders (id serial primary key, user_id int, status text);
 INSERT INTO v_users (name) SELECT 'u'||g FROM generate_series(1,10) g;
 INSERT INTO v_orders (user_id, status) SELECT 1 + (g % 10), 'paid' FROM generate_series(1,50) g;`);
const sql: string[] = [];
const a = await app({ default: 'db', connections: { db: { driver: 'pgsql', url: URL, max: 2 } }, models: [User] }, (s) => sql.push(s.text));
await a.run(async (db) => {
	const page = await db.model(User).query().join('v_users.id', 'v_orders.user_id').where({ 'v_orders.status': 'paid' } as any).groupBy('v_users.id').orderBy({ id: 'asc' } as any).paginate({ page: 1, perPage: 4 });
	console.log('10 users with paid orders; page 1 rows', page.data.length, 'meta', JSON.stringify(page.meta));
});
console.log(sql.filter((s) => s.includes('COUNT')).join('\n'));
await a.close(); await raw.unsafe('DROP TABLE v_orders; DROP TABLE v_users'); await raw.close();
