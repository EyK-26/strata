// PERF-03/04 on a private Redis (127.0.0.1:6397). Usage: bun cache.ts <amp|ops|cap|flush> [maxEntries]
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { RedisClient } from 'bun';
import { defineModel, field } from '@getstrata/core/database/model';
import { fixture, stats } from './fixture';
const REDIS = 'redis://127.0.0.1:6397';
const task = process.argv[2]; const maxEntries = process.argv[3] ?? '10000';
class Note extends defineModel({ table: 'note', fields: { id: field.number(), body: field.string() } }) { static $fillable = ['body'] as const; static $timestamps = false; }
process.env.VP_REDIS_URL = REDIS;
const app = fixture({ models: [Note] });
Object.assign(process.env, { CACHE_DRIVER: 'redis', REDIS_URL: REDIS, APP_KEY_PREFIX: 'strata:audit:verify-perf', CACHE_MAX_ENTRIES: maxEntries, ...(task === 'amp' ? { QUEUE_DRIVER: 'redis', QUEUE_REDIS_TRANSPORT: 'lists' } : {}) });
const raw = new RedisClient(REDIS);
await raw.send('FLUSHDB', []); // private instance
let boot: any;
try { boot = await app.bootstrapApp({ migrate: false, mode: 'command' }); } catch (e) { console.log(`CACHE_MAX_ENTRIES=${maxEntries}: boot failed: ${(e as Error).message}`); process.exit(0); }
const cache = boot.context.dependencies.cache;
const cmd = { kind: 'command', actor: { kind: 'system', policy: 'bench' } } as const;
if (task === 'amp') {
	const root = (boot as any).root ?? undefined;
	const dbFile = (app as any).root ? join((app as any).root, 'database.sqlite') : undefined;
	void root; void dbFile;
	await boot.invoke(cmd, ({ database }: any) => database.execute({ text: 'CREATE TABLE IF NOT EXISTS note (id INTEGER PRIMARY KEY, body TEXT NOT NULL)', params: [] }));
	for (const n of [1, 100, 1000]) {
		const before = new Set((await raw.send('KEYS', ['*'])) as string[]);
		const lens0 = new Map<string, number>(); for (const k of before) if ((await raw.send('TYPE', [k])) === 'list') lens0.set(k, Number(await raw.send('LLEN', [k])));
		await boot.invoke(cmd, ({ database }: any) => database.transaction(async (tx: any) => { for (let i = 0; i < n; i++) await tx.model(Note).create({ body: `n${i}` }); }));
		await Bun.sleep(100);
		let jobs = 0; let sample = '';
		for (const k of (await raw.send('KEYS', ['*'])) as string[]) if ((await raw.send('TYPE', [k])) === 'list') { const l = Number(await raw.send('LLEN', [k])); jobs += l - (lens0.get(k) ?? 0); if (!sample && l) sample = `${k} ${String(await raw.send('LINDEX', [k, '-1'])).slice(0, 140)}`; }
		console.log(`${n} creates in one transaction -> ${jobs} new queued jobs; sample: ${sample}`);
	}
} else if (task === 'ops') {
	const value = { id: 1, name: 'cached value', body: 'x'.repeat(500) };
	await cache.put('k', value, 600_000); await raw.send('SET', ['strata:audit:verify-perf:rawk', JSON.stringify(value)]);
	const conns = Array.from({ length: 32 }, () => new RedisClient(REDIS));
	const bench = async (label: string, conc: number, fn: (i: number) => Promise<unknown>) => {
		const xs: number[] = [];
		for (let r = 0; r < 3; r++) { const n = conc === 1 ? 5000 : 30000; let next = 0; const t = performance.now(); await Promise.all(Array.from({ length: conc }, async (_, w) => { while (next < n) { next++; await fn(w); } })); xs.push(n / ((performance.now() - t) / 1000)); }
		console.log(`${label.padEnd(30)} c=${String(conc).padEnd(3)} ops/s=${stats(xs).fmt(0)}`);
	};
	for (const c of [1, 32]) {
		await bench('raw GET + JSON.parse', c, async (w) => JSON.parse(String(await conns[w]!.get('strata:audit:verify-perf:rawk'))));
		await bench('cache.get (hit)', c, () => cache.get('k'));
		await bench('cache.remember (hit)', c, () => cache.remember('k', async () => value, 600_000));
	}
	const s0 = String(await raw.send('INFO', ['commandstats']));
	for (let i = 0; i < 2000; i++) await cache.get('k');
	const s1 = String(await raw.send('INFO', ['commandstats']));
	const ev = (s: string) => { const m = /cmdstat_(?:eval|evalsha):calls=(\d+),usec=(\d+)/.exec(s); return [Number(m?.[1] ?? 0), Number(m?.[2] ?? 0)]; };
	const g = (s: string) => { const m = /cmdstat_get:calls=(\d+),usec=(\d+)/.exec(s); return [Number(m?.[1] ?? 0), Number(m?.[2] ?? 0)]; };
	const [c0, u0] = ev(s0); const [c1, u1] = ev(s1);
	const t0 = String(await raw.send('INFO', ['commandstats'])); for (let i = 0; i < 2000; i++) await conns[0]!.get('strata:audit:verify-perf:rawk'); const t1 = String(await raw.send('INFO', ['commandstats']));
	console.log(`Redis CPU per cache.get: ${((u1 - u0) / (c1 - c0)).toFixed(1)}us per EVAL, ${(c1 - c0) / 2000} EVAL/get; raw GET ${((g(t1)[1] - g(t0)[1]) / (g(t1)[0] - g(t0)[0])).toFixed(2)}us`);
	for (const c of conns) c.close();
} else if (task === 'cap') {
	const n = Number(maxEntries) * 2; const value = { body: 'x'.repeat(200) };
	for (let i = 0; i < n; i++) await cache.put(`k${i}`, value, 600_000);
	let hits = 0; for (let i = 0; i < 2000; i++) if ((await cache.get(`k${Math.floor((i * n) / 2000)}`)) !== undefined) hits++;
	console.log(`CACHE_MAX_ENTRIES=${maxEntries}: after ${n} puts, sampled hits ${hits}/2000; size=${await cache.size?.()}`);
} else if (task === 'flush') {
	const n = Number(maxEntries); const value = { id: 1, body: 'x'.repeat(500) };
	let next = 0; await Promise.all(Array.from({ length: 32 }, async () => { while (next < n) { const i = next++; await cache.tags(i % 2 ? 'odd' : 'even').put(`k${i}`, value, 600_000); } }));
	for (const tag of ['none-such', 'none-such', 'none-such']) {
		const pings: number[] = []; let stop = false; const c = new RedisClient(REDIS);
		const pinger = (async () => { while (!stop) { const p = performance.now(); await c.send('PING', []); pings.push(performance.now() - p); await Bun.sleep(1); } })();
		await Bun.sleep(30); const f = performance.now(); await cache.tags(tag).flush(); const ms = performance.now() - f; stop = true; await pinger; c.close();
		console.log(`entries=${n} flush tag '${tag}' ${ms.toFixed(1)}ms, max concurrent PING ${Math.max(...pings).toFixed(1)}ms`);
	}
	const f = performance.now(); await cache.forget('k1'); console.log(`entries=${n} forget(one key) ${(performance.now() - f).toFixed(1)}ms`);
}
await boot.application.stop({ reason: 'done' });
await raw.send('FLUSHDB', []); raw.close();
process.exit(0);
