import { defineModel, field } from '@getstrata/core/database/model';
import { benchDefinition, defineApp } from '../runtime/appFixture';
const URL = 'postgresql://postgres:pw@localhost:5432/audit_perf';
class Child extends defineModel({ table: 'children', fields: { id: field.number(), parent_id: field.number(), body: field.string(), score: field.number(), meta: field.nullable(field.json()), created_at: field.timestamp() } }) {
	static $fillable = ['parent_id', 'body', 'score', 'meta'] as const;
	static $timestamps = false;
}
const app = defineApp(benchDefinition({ database: () => ({ driver: 'pgsql', url: URL, max: 4 }), models: [Child] }));
const boot = await (app as any).bootstrapApp({ migrate: false });
const cmd = { kind: 'command', actor: { kind: 'system', policy: 'bench' } } as const;
const mode = process.argv[2] ?? 'profile';
if (mode === 'retain') {
	Bun.gc(true);
	const h0 = process.memoryUsage().heapUsed;
	const rows = await boot.invoke(cmd, ({ database }: any) => database.model(Child).repository().findAll());
	Bun.gc(true);
	const h1 = process.memoryUsage().heapUsed;
	const models = await boot.invoke(cmd, ({ database }: any) => database.model(Child).query().get());
	Bun.gc(true);
	const h2 = process.memoryUsage().heapUsed;
	console.log(`retained heap: ${rows.length} plain rows=${((h1 - h0) / 1048576).toFixed(1)}MB (${((h1 - h0) / rows.length).toFixed(0)} B/row); ${models.length} models=${((h2 - h1) / 1048576).toFixed(1)}MB (${((h2 - h1) / models.length).toFixed(0)} B/model)`);
} else {
	for (let i = 0; i < 15; i++) await boot.invoke(cmd, ({ database }: any) => database.model(Child).query().limit(10000).get());
}
await boot.application.stop({ reason: 'done' });
process.exit(0);
