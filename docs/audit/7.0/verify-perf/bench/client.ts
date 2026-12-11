// Closed-loop keep-alive client: C loops for D seconds after W seconds warm-up. Prints JSON.
const [url, c = '32', d = '8', w = '2'] = process.argv.slice(2);
async function phase(ms: number, rec: boolean) {
	const lat: number[] = []; const st: Record<number, number> = {}; let errors = 0;
	const end = performance.now() + ms;
	const loop = async () => { while (performance.now() < end) { const t = performance.now(); try { const r = await fetch(url!); await r.arrayBuffer(); if (rec) { lat.push(performance.now() - t); st[r.status] = (st[r.status] ?? 0) + 1; } } catch { errors++; } } };
	const t0 = performance.now(); await Promise.all(Array.from({ length: Number(c) }, loop));
	return { lat, st, errors, secs: (performance.now() - t0) / 1000 };
}
await phase(Number(w) * 1000, false);
process.stdout.write('GO\n');
const r = await phase(Number(d) * 1000, true);
r.lat.sort((a, b) => a - b);
console.log(JSON.stringify({ n: r.lat.length, secs: r.secs, p50: r.lat[Math.floor(r.lat.length / 2)], p99: r.lat[Math.floor(r.lat.length * 0.99)], st: r.st, errors: r.errors }));
