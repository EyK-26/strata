// Baseline: serial reliable-queue consumer with raw Bun RedisClient (LMOVE + LREM per job), and XREADGROUP+XACK.
import { RedisClient } from 'bun';
const r = new RedisClient('redis://localhost:6379');
const key = `strata:audit:perf:raw${Date.now()}`;
const n = Number(process.argv[2] ?? 50000);
const msg = JSON.stringify({ name: 'bench.count', payload: { n: 1 }, attempts: 0, id: crypto.randomUUID() });
for (let rep = 0; rep < 3; rep++) {
	const batch = Array.from({ length: n }, () => msg);
	for (let i = 0; i < n; i += 1000) await r.send('RPUSH', [key, ...batch.slice(i, i + 1000)]);
	const t0 = performance.now();
	for (let i = 0; i < n; i++) {
		const m = await r.send('LMOVE', [key, `${key}:processing`, 'LEFT', 'RIGHT']);
		JSON.parse(m as string);
		await r.send('LREM', [`${key}:processing`, '1', m as string]);
	}
	const ms = performance.now() - t0;
	console.log(`raw list serial LMOVE+LREM: ${n} in ${ms.toFixed(0)}ms = ${Math.round(n / (ms / 1000))} jobs/s`);
}
await r.send('DEL', [key, `${key}:processing`]);
r.close();
