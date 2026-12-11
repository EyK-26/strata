// DBO-07 / PERF-08: hydration cost, 8-column rows (jsonb, numeric, timestamptz, boolean), Postgres.
// Usage: bun hydrate.ts <rows>
import { SQL } from 'bun';
import { defineModel, field } from '@getstrata/core/database/model';
import { fixture, PG_URL, stats } from './fixture';
class Wide extends defineModel({ table: 'wide', fields: { id: field.number(), account_id: field.number(), title: field.string(), body: field.string(), amount: field.string(), active: field.boolean(), tags: field.nullable(field.json()), created_at: field.timestamp() } }) {
	static $fillable = ['account_id', 'title', 'body', 'amount', 'active', 'tags'] as const;
	static $timestamps = false;
}
const n = Number(process.argv[2] ?? 100000);
const raw = new SQL(PG_URL, { max: 2 });
const [{ c }] = await raw`SELECT count(*)::int AS c FROM wide`;
if (c !== n) {
	await raw`TRUNCATE wide RESTART IDENTITY`;
	const rows = Array.from({ length: n }, (_, i) => ({ account_id: i % 500, title: `title ${i}`, body: `body ${i} lorem ipsum dolor sit amet consectetur`, amount: (i % 10000) / 100, active: i % 2 === 0, tags: { tag: `t${i % 13}`, n: i } }));
	for (let i = 0; i < n; i += 5000) await raw`INSERT INTO wide ${raw(rows.slice(i, i + 5000), 'account_id', 'title', 'body', 'amount', 'active', 'tags')}`;
	await raw`ANALYZE wide`;
}
const app = fixture({ database: () => ({ driver: 'pgsql', url: PG_URL, max: 4 }), models: [Wide] });
const boot = await app.bootstrapApp({ migrate: false });
const run = <T>(w: (db: any) => Promise<T>) => boot.invoke({ kind: 'command', actor: { kind: 'system', policy: 'bench' } }, ({ database }: any) => w(database)) as Promise<T>;
const cols = ['id', 'account_id', 'title', 'body', 'amount', 'active', 'tags', 'created_at'];
async function time(label: string, fn: () => Promise<unknown[]>) {
	const xs: number[] = []; let heap = 0;
	for (let r = 0; r < 3; r++) {
		Bun.gc(true); const h0 = process.memoryUsage().heapUsed; const t = performance.now();
		const out = await fn(); xs.push(performance.now() - t);
		if (out.length !== n) throw new Error(`count ${out.length}`);
		(globalThis as any).keep = out; Bun.gc(true); heap = (process.memoryUsage().heapUsed - h0) / n; (globalThis as any).keep = undefined;
	}
	const s = stats(xs);
	console.log(`${label.padEnd(36)} ms=${s.fmt(0)} us/row=${((s.med * 1000) / n).toFixed(2)} retained=${heap.toFixed(0)}B/row`);
	return s.med;
}
const rawMs = await time('raw Bun SQL SELECT *', () => raw`SELECT * FROM wide ORDER BY id`);
await time('repository().findAll()', () => run((db) => db.model(Wide).repository().findAll()));
await time('query().select(all).get() projection', () => run((db) => db.model(Wide).query().orderBy({ id: 'asc' }).select(...cols).get()));
const modelMs = await time('model query().get()', () => run((db) => db.model(Wide).query().orderBy({ id: 'asc' }).get()));
console.log(`model/raw = ${(modelMs / rawMs).toFixed(1)}x`);
await boot.application.stop({ reason: 'done' }); await raw.close(); process.exit(0);
