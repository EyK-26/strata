// Redis cache get/remember throughput through the application cache vs raw Bun RedisClient.
import { RedisClient } from 'bun';
import { benchDefinition, defineApp } from '../runtime/appFixture';

const prefix = `strata:audit:perf:c${Date.now()}`;
const definition = benchDefinition() as any;
Object.assign(process.env, { CACHE_DRIVER: 'redis', REDIS_URL: 'redis://localhost:6379', APP_KEY_PREFIX: prefix });
const app = defineApp(definition);
const boot = await (app as any).bootstrapApp({ migrate: false, mode: 'command' });
const cache = boot.context.dependencies.cache;
const raw = new RedisClient('redis://localhost:6379');
const value = { id: 1, name: 'cached value', tags: ['a', 'b'], nested: { n: 42, s: 'x'.repeat(200) } };
await cache.put('k-hit', value, 600_000);
await raw.send('SET', [`${prefix}:raw-hit`, JSON.stringify(value)]);

async function bench(label: string, n: number, concurrency: number, fn: (i: number) => Promise<unknown>) {
	const xs: number[] = [];
	for (let r = 0; r < 3; r++) {
		let next = 0;
		const t0 = performance.now();
		await Promise.all(Array.from({ length: concurrency }, async () => { while (next < n) await fn(next++); }));
		xs.push(n / ((performance.now() - t0) / 1000));
	}
	xs.sort((a, b) => a - b);
	console.log(`${label.padEnd(48)} c=${String(concurrency).padStart(2)} median=${Math.round(xs[1]!)} ops/s [${Math.round(xs[0]!)}..${Math.round(xs[2]!)}]`);
}
for (const c of [1, 32]) {
	await bench('raw GET + JSON.parse', 20000, c, async () => JSON.parse((await raw.send('GET', [`${prefix}:raw-hit`])) as string));
	await bench('cache.get (hit)', 20000, c, () => cache.get('k-hit'));
	await bench('cache.remember (hit)', 20000, c, () => cache.remember('k-hit', async () => value, 600_000));
	await bench('cache.remember (miss -> put), distinct keys', 10000, c, (i) => cache.remember(`m-${c}-${i}`, async () => value, 600_000));
	await bench('cache.tags([t]).remember (hit)', 10000, c, () => cache.tags('notes').remember('tagged', async () => value, 600_000));
}
await boot.application.stop({ reason: 'done' });
const leftover = (await raw.send('KEYS', [`${prefix}:*`])) as string[];
for (let i = 0; i < leftover.length; i += 1000) await raw.send('DEL', leftover.slice(i, i + 1000));
console.log(`cleaned ${leftover.length} keys`);
raw.close();
process.exit(0);
