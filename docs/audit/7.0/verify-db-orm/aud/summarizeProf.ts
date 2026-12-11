const file = process.argv[2];
const p = JSON.parse(await Bun.file(file).text());
const nodes = new Map<number, any>(p.nodes.map((n: any) => [n.id, n]));
const self = new Map<number, number>();
const dt = p.timeDeltas; const samples = p.samples;
for (let i = 0; i < samples.length; i++) self.set(samples[i], (self.get(samples[i]) ?? 0) + (dt[i] ?? 0));
// total = self + children
const parent = new Map<number, number>();
for (const n of p.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
const total = new Map<string, number>(); const selfBy = new Map<string, number>();
const key = (n: any) => `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('/').slice(-1)[0]}:${n.callFrame.lineNumber + 1}`;
for (const [id, t] of self) {
	const n = nodes.get(id); selfBy.set(key(n), (selfBy.get(key(n)) ?? 0) + t);
	const seen = new Set<string>();
	for (let cur: number | undefined = id; cur !== undefined; cur = parent.get(cur)) { const k = key(nodes.get(cur)); if (seen.has(k)) continue; seen.add(k); total.set(k, (total.get(k) ?? 0) + t); }
}
const all = [...self.values()].reduce((a, b) => a + b, 0);
console.log('TOTAL ms', (all / 1000).toFixed(0));
console.log('--- top inclusive');
for (const [k, t] of [...total].sort((a, b) => b[1] - a[1]).slice(0, 40)) console.log((t / 1000).toFixed(0).padStart(7), k);
console.log('--- top self');
for (const [k, t] of [...selfBy].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log((t / 1000).toFixed(0).padStart(7), k);
