// Count queue jobs enqueued by automatic model cache invalidation for N model writes (private Redis 6390).
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { RedisClient } from 'bun';
import { defineModel, field } from '@getstrata/core/database/model';
import { benchDefinition, defineApp } from '../runtime/appFixture';
class Note extends defineModel({ table: 'note', fields: { id: field.number(), body: field.string() } }) {
	static $fillable = ['body'] as const;
	static $timestamps = false;
}
const REDIS = 'redis://localhost:6390';
const prefix = 'strata:audit:perf:wa';
const definition = benchDefinition({ models: [Note] }) as any;
Object.assign(process.env, { QUEUE_DRIVER: 'redis', CACHE_DRIVER: 'redis', REDIS_URL: REDIS, APP_KEY_PREFIX: prefix, QUEUE_REDIS_TRANSPORT: 'lists' });
const db = new Database(join(definition.root, 'database.sqlite'));
db.run('CREATE TABLE note (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
const raw = new RedisClient(REDIS);
await raw.send('FLUSHDB', []);
const boot = await (defineApp(definition) as any).bootstrapApp({ migrate: false, mode: 'command' });
const cmd = { kind: 'command', actor: { kind: 'system', policy: 'bench' } } as const;
const n = 1000;
await boot.invoke(cmd, ({ database }: any) => database.transaction(async (tx: any) => { for (let i = 0; i < n; i++) await tx.model(Note).create({ body: `n${i}` }); }));
await Bun.sleep(200);
const len = await raw.send('LLEN', [`${prefix}:queue:default`]);
const sample = await raw.send('LINDEX', [`${prefix}:queue:default`, '0']);
console.log(`${n} creates in ONE transaction -> ${len} queued jobs; first: ${String(sample).slice(0, 160)}`);
await boot.application.stop({ reason: 'done' });
await raw.send('FLUSHDB', []);
raw.close();
process.exit(0);
