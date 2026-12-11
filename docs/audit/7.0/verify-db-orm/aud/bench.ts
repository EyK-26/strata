// Hydration and serialization cost per row vs raw query baseline (Postgres, own database).
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { SQL } from 'bun';
import { app } from './harness.ts';
const URL = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_orm';
class Order extends defineModel({ table: 'b_orders', fields: {
	id: field.number(), customer_id: field.number(), status: field.string(), total: field.string(),
	note: field.nullable(field.string()), meta: field.json<{ a: number; tags: string[] }>(), paid: field.boolean(), created_at: field.timestamp(),
} }) {
	static $guarded = [] as const; static $timestamps = false; static $hidden = ['note'];
	lines() { return this.hasMany(Line, 'order_id'); }
}
class Line extends defineModel({ table: 'b_lines', fields: { id: field.number(), order_id: field.number(), sku: field.string(), qty: field.number() } }) {
	static $guarded = [] as const; static $timestamps = false;
}
const N = Number(process.argv[2] ?? 100000);
const raw = new SQL({ url: URL, max: 2 });
const [{ c }] = await raw.unsafe(`SELECT to_regclass('b_orders') IS NOT NULL AND (SELECT count(*) FROM b_orders) = ${N} AS c`).catch(() => [{ c: false }]);
if (!c) {
	await raw.unsafe(`DROP TABLE IF EXISTS b_lines; DROP TABLE IF EXISTS b_orders;
	CREATE TABLE b_orders (id serial primary key, customer_id int, status text, total numeric(12,2), note text, meta jsonb, paid boolean, created_at timestamptz);
	INSERT INTO b_orders (customer_id, status, total, note, meta, paid, created_at)
	  SELECT g % 1000, 'paid', (g % 997)::numeric / 7, 'note ' || g, jsonb_build_object('a', g, 'tags', jsonb_build_array('x','y')), g % 2 = 0, now() - (g || ' seconds')::interval FROM generate_series(1, ${N}) g;
	CREATE TABLE b_lines (id serial primary key, order_id int, sku text, qty int);
	INSERT INTO b_lines (order_id, sku, qty) SELECT (g % ${N}) + 1, 'sku' || g, g % 5 FROM generate_series(1, ${N * 3}) g;
	CREATE INDEX ON b_lines (order_id); ANALYZE;`);
}
const a = await app({ default: 'db', connections: { db: { driver: 'pgsql', url: URL, max: 2 } }, models: [Order, Line] });
const mem = () => Math.round(process.memoryUsage().heapUsed / 1e6);
async function time(label: string, fn: () => Promise<unknown>, reps = 3) {
	const ts: number[] = []; let out: unknown; let peak = 0;
	for (let i = 0; i < reps; i++) { Bun.gc(true); const m0 = mem(); const t = performance.now(); out = await fn(); ts.push(performance.now() - t); peak = Math.max(peak, mem() - m0); }
	const best = Math.min(...ts);
	const len = Array.isArray(out) ? out.length : (out as any)?.data?.length ?? '';
	console.log(`${label.padEnd(58)} best ${best.toFixed(0).padStart(6)} ms  (${(best * 1000 / N).toFixed(2)} us/row)  heap+${peak}MB  n=${len}`);
	return out;
}
console.log(`rows=${N}`);
await time('raw Bun SQL SELECT *', () => raw.unsafe('SELECT * FROM b_orders ORDER BY id'));
await a.run(async (db) => {
	await time('session.execute (framework raw path)', () => db.execute({ text: 'SELECT * FROM b_orders ORDER BY id', params: [] }));
	await time('repository().findAll() plain rows', () => db.model(Order).repository().findAll({ orderBy: { id: 'asc' } }));
	await time('repository().query().get() plain rows', () => db.model(Order).repository().query().orderBy({ id: 'asc' }).get());
	await time('model query().select(8 cols).get() projection', () => db.model(Order).query().orderBy({ id: 'asc' }).select('id', 'customer_id', 'status', 'total', 'note', 'meta', 'paid', 'created_at').get());
	const models = await time('model query().get() hydrated models', () => db.model(Order).query().orderBy({ id: 'asc' }).get()) as any[];
	await time('  + models.map(toJSON())', async () => models.map((m) => m.toJSON()));
	await time('  + JSON.stringify(models)', async () => [JSON.stringify(models)]);
	await time('  + models.map(toObject())', async () => models.map((m) => m.toObject()));
	await time('  + models.map(m => m.get("status"))', async () => models.map((m) => m.get('status')));
	const plain = await raw.unsafe('SELECT * FROM b_orders ORDER BY id');
	await time('  baseline JSON.stringify(raw rows)', async () => [JSON.stringify(plain)]);
	const lim = Math.min(N, 10000);
	await time(`with('lines') on ${lim} parents (~3 children each)`, () => db.model(Order).query().orderBy({ id: 'asc' }).limit(lim).with('lines').get(), 2);
	await time(`raw: ${lim} parents + IN() children`, async () => { const p = await raw.unsafe(`SELECT * FROM b_orders ORDER BY id LIMIT ${lim}`); const ch = await raw.unsafe(`SELECT * FROM b_lines WHERE order_id = ANY($1)`, [p.map((r: any) => r.id)]); return p; }, 2);
	await time('paginate({page:1, perPage:50})', () => db.model(Order).query().paginate({ page: 1, perPage: 50 }), 3);
	await time(`paginate({page:${N / 50}, perPage:50}) last page`, () => db.model(Order).query().paginate({ page: N / 50, perPage: 50 }), 3);
	await time('keysetPaginate first page 50', () => db.model(Order).query().keysetPaginate({ perPage: 50, orderBy: [{ column: 'id', direction: 'asc' }] }), 3);
});
await a.close();
await raw.close();
