// OPS-04: exact-key invalidate and tag flush scan + decode every entry in Lua.
import RedisCacheStore from '/home/user/strata/src/core/cache/redisCacheStore.ts';
const ns = 'strata:audit:verify-runtime-ops:inv:';
const payload = 'x'.repeat(1024);
for (const n of [100, 1000, 10000]) {
	const store = new RedisCacheStore('redis://localhost:6379', 3_600_000, n, {}, `${ns}${n}:`);
	await store.clear();
	for (let i = 0; i < n; i += 500) await Promise.all(Array.from({ length: Math.min(500, n - i) }, (_, j) => store.set(`k:${i + j}`, { payload }, null)));
	const time = async (work: () => Promise<unknown>) => { const runs = 5; const t = performance.now(); for (let r = 0; r < runs; r++) await work(); return ((performance.now() - t) / runs).toFixed(2); };
	console.log(`entries=${n} get=${await time(() => store.get('k:1'))}ms forget(missing)=${await time(() => store.invalidate('missing-key'))}ms flushTags(unused)=${await time(() => store.flushTags(['unused-tag']))}ms`);
	await store.clear(); store.close();
}
