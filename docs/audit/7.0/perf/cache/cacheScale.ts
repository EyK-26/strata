// Redis cache capacity and invalidation cost on a private Redis (port 6390).
import { RedisClient } from 'bun';
import { benchDefinition, defineApp } from '../runtime/appFixture';
const REDIS = 'redis://localhost:6390';
const maxEntries = process.argv[2] ?? '10000';
const prefix = `strata:audit:perf:scale`;
const definition = benchDefinition() as any;
Object.assign(process.env, { CACHE_DRIVER: 'redis', REDIS_URL: REDIS, APP_KEY_PREFIX: prefix, CACHE_MAX_ENTRIES: maxEntries });
let boot: any;
try {
	boot = await (defineApp(definition) as any).bootstrapApp({ migrate: false, mode: 'command' });
} catch (error) {
	console.log(`CACHE_MAX_ENTRIES=${maxEntries}: boot failed: ${(error as Error).message}`);
	process.exit(0);
}
const cache = boot.context.dependencies.cache;
const raw = new RedisClient(REDIS);
await raw.send('FLUSHDB', []); // private instance only
const value = { id: 1, name: 'cached value', body: 'x'.repeat(500) };
const total = Number(maxEntries) * 2;
let next = 0;
const t0 = performance.now();
await Promise.all(Array.from({ length: 32 }, async () => { while (next < total) { const i = next++; await cache.tags(i % 2 ? 'odd' : 'even').put(`k${i}`, value, 600_000); } }));
console.log(`put ${total} keys (CACHE_MAX_ENTRIES=${maxEntries}) in ${(performance.now() - t0).toFixed(0)}ms`);
let hits = 0;
for (let i = 0; i < total; i += Math.max(1, Math.floor(total / 2000))) if ((await cache.get(`k${i}`)) !== undefined) hits++;
const keys = (await raw.send('KEYS', ['*'])) as string[];
const sizes: string[] = [];
for (const k of keys) {
	const type = await raw.send('TYPE', [k]);
	const len = type === 'hash' ? await raw.send('HLEN', [k]) : type === 'zset' ? await raw.send('ZCARD', [k]) : '?';
	sizes.push(`${k.replace(prefix, '')}=${type}:${len}`);
}
console.log(`redis keys: ${sizes.join(' ')}; sampled hit ratio ${hits}/2000`);
// Invalidation cost: tag flush scans every entry in the namespace inside one Lua script.
for (const tag of ['none-such', 'odd']) {
	const pings: number[] = [];
	let stop = false;
	const pinger = (async () => { const c = new RedisClient(REDIS); while (!stop) { const p0 = performance.now(); await c.send('PING', []); pings.push(performance.now() - p0); await Bun.sleep(1); } c.close(); })();
	await Bun.sleep(50);
	const f0 = performance.now();
	await cache.tags(tag).flush();
	const flushMs = performance.now() - f0;
	stop = true;
	await pinger;
	console.log(`flush tag '${tag}': ${flushMs.toFixed(1)}ms; concurrent PING max latency ${Math.max(...pings).toFixed(1)}ms`);
	if (tag === 'none-such') {
		const before = (await raw.send('INFO', ['commandstats'])) as string;
		const evalUsec = (s: string) => Number(/cmdstat_eval:calls=(\d+),usec=(\d+)/.exec(s)?.[2] ?? 0);
		const evalCalls = (s: string) => Number(/cmdstat_eval:calls=(\d+)/.exec(s)?.[1] ?? 0);
		for (let i = 0; i < 2000; i++) await cache.get(`k${(i * 2) % total}`);
		const after = (await raw.send('INFO', ['commandstats'])) as string;
		console.log(`server-side cost per cache.get: ${((evalUsec(after) - evalUsec(before)) / (evalCalls(after) - evalCalls(before))).toFixed(1)}us per EVAL, ${(evalCalls(after) - evalCalls(before)) / 2000} EVAL per get`);
	}
}
await boot.application.stop({ reason: 'done' });
await raw.send('FLUSHDB', []);
raw.close();
process.exit(0);
