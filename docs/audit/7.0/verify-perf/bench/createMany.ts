// PERF-01: parent.children().createMany(N) wall time on Postgres (3 reps), plus the raw
// multi-row INSERT for the same rows as a reference.
import { SQL } from 'bun';
import { defineModel, field } from '@getstrata/core/database/model';
import { fixture, PG_URL, stats } from './fixture';

class Child extends defineModel({ table: 'children', fields: { id: field.number(), parent_id: field.number(), body: field.string(), score: field.number(), meta: field.nullable(field.json()), created_at: field.timestamp() } }) {
	static $fillable = ['parent_id', 'body', 'score', 'meta'] as const;
	static $timestamps = false;
}
class Parent extends defineModel({ table: 'parents', fields: { id: field.number(), name: field.string(), created_at: field.timestamp() } }) {
	static $fillable = ['name'] as const;
	static $timestamps = false;
	children() { return this.hasMany(() => Child, 'parent_id'); }
}
const app = fixture({ database: () => ({ driver: 'pgsql', url: PG_URL, max: 4 }), models: [Parent, Child] });
const boot = await app.bootstrapApp({ migrate: false });
const raw = new SQL(PG_URL, { max: 2 });
const cmd = { kind: 'command', actor: { kind: 'system', policy: 'bench' } } as const;
const reps = Number(process.argv[3] ?? 3);
for (const n of (process.argv[2] ?? '250,1000').split(',').map(Number)) {
	const rows = Array.from({ length: n }, (_, i) => ({ body: `b${i}`, score: i, meta: null }));
	const xs: number[] = [];
	for (let r = 0; r < reps; r++) {
		await raw`TRUNCATE children, parents RESTART IDENTITY`;
		await raw`INSERT INTO parents (name) VALUES ('p')`;
		const t0 = performance.now();
		await boot.invoke(cmd, async ({ database }: any) => { const p = await database.model(Parent).findOrFail(1); await p.children().createMany(rows); });
		xs.push(performance.now() - t0);
	}
	const [count] = await raw`SELECT count(*)::int AS c FROM children`;
	const s = stats(xs);
	console.log(`createMany(${n}) ms=${s.fmt(0)} per-row=${(s.med / n).toFixed(2)}ms rows=${count.c}`);
}
await boot.application.stop({ reason: 'done' });
await raw.close();
process.exit(0);
