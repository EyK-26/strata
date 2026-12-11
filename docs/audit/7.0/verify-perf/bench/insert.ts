// PERF-09: 10,000-row insert paths on Postgres, 3 reps each.
import { SQL } from 'bun';
import { defineModel, field } from '@getstrata/core/database/model';
import { fixture, PG_URL, stats } from './fixture';
class Child extends defineModel({ table: 'children', fields: { id: field.number(), parent_id: field.number(), body: field.string(), score: field.number(), meta: field.nullable(field.json()), created_at: field.timestamp() } }) {
	static $fillable = ['parent_id', 'body', 'score', 'meta'] as const; static $timestamps = false;
}
const n = Number(process.argv[2] ?? 10000);
const app = fixture({ database: () => ({ driver: 'pgsql', url: PG_URL, max: 4 }), models: [Child] });
const boot = await app.bootstrapApp({ migrate: false });
const raw = new SQL(PG_URL, { max: 4 });
const run = <T>(w: (db: any) => Promise<T>) => boot.invoke({ kind: 'command', actor: { kind: 'system', policy: 'bench' } }, ({ database }: any) => w(database)) as Promise<T>;
const rows = Array.from({ length: n }, (_, i) => ({ parent_id: (i % 1000) + 1, body: `body ${i} lorem ipsum`, score: i % 997, meta: { tag: `t${i % 13}`, n: i } }));
async function time(label: string, fn: () => Promise<unknown>) {
	const xs: number[] = [];
	for (let r = 0; r < 3; r++) { await raw`TRUNCATE children RESTART IDENTITY`; const t = performance.now(); await fn(); xs.push(performance.now() - t); const [{ c }] = await raw`SELECT count(*)::int AS c FROM children`; if (c !== n) throw new Error(`count ${c}`); }
	console.log(`${label.padEnd(44)} ms=${stats(xs).fmt(0)} us/row=${((stats(xs).med * 1000) / n).toFixed(0)}`);
}
await time('raw multi-row INSERT (5,000 rows/stmt)', async () => { for (let i = 0; i < n; i += 5000) await raw`INSERT INTO children ${raw(rows.slice(i, i + 5000))}`; });
await time('raw single-row INSERT, sequential', async () => { for (const r of rows) await raw`INSERT INTO children ${raw(r)}`; });
await time('raw single-row INSERT, sequential, one tx', () => raw.begin(async (tx) => { for (const r of rows) await tx`INSERT INTO children ${tx(r)}`; }));
await time('ORM create() loop', () => run(async (db) => { const m = db.model(Child); for (const r of rows) await m.create(r); }));
await time('ORM create() loop in one transaction', () => run((db) => db.transaction(async (tx: any) => { const m = tx.model(Child); for (const r of rows) await m.create(r); })));
await boot.application.stop({ reason: 'done' }); await raw.close(); process.exit(0);
