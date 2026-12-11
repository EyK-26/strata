// Proof: an exact-key forget() decodes every stored entry in Lua (ZRANGE 0 -1 + cjson),
// so its Redis-blocking cost grows with entry count and payload size.
import RedisCacheStore from '/home/user/strata/src/core/cache/redisCacheStore.ts';
const ns = 'strata:audit:runtime-ops:inv:';
const payload = 'x'.repeat(Number(process.argv[2] ?? 1024));
for (const n of [100, 1000, 10000]) {
	const store = new RedisCacheStore('redis://localhost:6379', 3_600_000, n, {}, `${ns}${n}:`);
	await store.clear();
	for (let i = 0; i < n; i += 500) await Promise.all(Array.from({ length: Math.min(500, n - i) }, (_, j) => store.set(`k:${i + j}`, { payload }, null)));
	const time = async (label: string, work: () => Promise<unknown>) => {
		const runs = 20; const t = performance.now();
		for (let r = 0; r < runs; r++) await work();
		return `${label}=${((performance.now() - t) / runs).toFixed(2)}ms`;
	};
	const get = await time('get', () => store.get('k:1'));
	const forget = await time('forget', () => store.invalidate('missing-key'));
	console.log(`entries=${n} payload=${payload.length}B ${get} ${forget} size=${await store.size()}`);
	await store.clear(); store.close();
}
