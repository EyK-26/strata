import { SQL } from 'bun';
import { defineModel, field } from '@getstrata/core/database/model';
import { benchDefinition, defineApp } from '../runtime/appFixture';
const URL = 'postgresql://postgres:pw@localhost:5432/audit_perf';
class Child extends defineModel({ table: 'children', fields: { id: field.number(), parent_id: field.number(), body: field.string(), score: field.number(), meta: field.nullable(field.json()), created_at: field.timestamp() } }) {
	static $fillable = ['parent_id', 'body', 'score', 'meta'] as const;
	static $timestamps = false;
}
const app = defineApp(benchDefinition({ database: () => ({ driver: 'pgsql', url: URL, max: 4 }), models: [Child] }));
const boot = await (app as any).bootstrapApp({ migrate: false });
const raw = new SQL(URL, { max: 2 });
await raw`TRUNCATE children, parents RESTART IDENTITY`;
await raw`INSERT INTO parents (name) VALUES ('p')`;
const cmd = { kind: 'command', actor: { kind: 'system', policy: 'bench' } } as const;
const n = Number(process.argv[2] ?? 3000);
const t0 = performance.now();
await boot.invoke(cmd, async ({ database }: any) => { const m = database.model(Child); for (let i = 0; i < n; i++) await m.create({ parent_id: 1, body: `b${i}`, score: i, meta: { tag: 'x', n: i } }); });
console.log(`seq create ${n}: ${(performance.now() - t0).toFixed(0)}ms`);
await boot.application.stop({ reason: 'done' });
await raw.close();
process.exit(0);
