// Scaling of hasMany createMany(N) vs sequential create().
import { SQL } from 'bun';
import { defineModel, field } from '@getstrata/core/database/model';
import { benchDefinition, defineApp } from '../runtime/appFixture';
const URL = 'postgresql://postgres:pw@localhost:5432/audit_perf';
class Child extends defineModel({ table: 'children', fields: { id: field.number(), parent_id: field.number(), body: field.string(), score: field.number(), meta: field.nullable(field.json()), created_at: field.timestamp() } }) {
	static $fillable = ['parent_id', 'body', 'score', 'meta'] as const;
	static $timestamps = false;
}
class Parent extends defineModel({ table: 'parents', fields: { id: field.number(), name: field.string(), created_at: field.timestamp() } }) {
	static $fillable = ['name'] as const;
	static $timestamps = false;
	children() { return this.hasMany(() => Child, 'parent_id'); }
}
const app = defineApp(benchDefinition({ database: () => ({ driver: 'pgsql', url: URL, max: 4 }), models: [Parent, Child] }));
const boot = await (app as any).bootstrapApp({ migrate: false });
const raw = new SQL(URL, { max: 2 });
const cmd = { kind: 'command', actor: { kind: 'system', policy: 'bench' } } as const;
const sizes = (process.argv[2] ?? '250,500,1000,2000').split(',').map(Number);
for (const n of sizes) {
	const rows = Array.from({ length: n }, (_, i) => ({ body: `b${i}`, score: i, meta: null }));
	const xs: number[] = [];
	for (let r = 0; r < 3; r++) {
		await raw`TRUNCATE children, parents RESTART IDENTITY`;
		await raw`INSERT INTO parents (name) VALUES ('p')`;
		const t0 = performance.now();
		await boot.invoke(cmd, async ({ database }: any) => { const p = await database.model(Parent).findOrFail(1); await p.children().createMany(rows); });
		xs.push(performance.now() - t0);
	}
	xs.sort((a, b) => a - b);
	const [count] = await raw`SELECT count(*)::int AS c FROM children`;
	console.log(`createMany(${n}) median=${xs[1]!.toFixed(0)}ms [${xs[0]!.toFixed(0)}..${xs[2]!.toFixed(0)}]  per-row=${(xs[1]! / n).toFixed(2)}ms rows=${count.c}`);
}
await boot.application.stop({ reason: 'done' });
await raw.close();
process.exit(0);
