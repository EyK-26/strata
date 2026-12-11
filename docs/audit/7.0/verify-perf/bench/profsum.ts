// Summarise a .cpuprofile: top self time and top inclusive time by function@file:line.
const [file, topN = '30'] = process.argv.slice(2);
const prof = JSON.parse(await Bun.file(file!).text());
const nodes = new Map<number, any>();
for (const n of prof.nodes) nodes.set(n.id, n);
const selfCount = new Map<number, number>();
for (const s of prof.samples) selfCount.set(s, (selfCount.get(s) ?? 0) + 1);
const total = prof.samples.length;
const parent = new Map<number, number>();
for (const n of prof.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
const key = (n: any) => `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.replace(/.*\/(dist|src)\//, '$1/')}:${n.callFrame.lineNumber + 1}`;
const self = new Map<string, number>();
const incl = new Map<string, number>();
for (const [id, count] of selfCount) {
	const n = nodes.get(id);
	self.set(key(n), (self.get(key(n)) ?? 0) + count);
	const seen = new Set<string>();
	for (let cur: number | undefined = id; cur !== undefined; cur = parent.get(cur)) {
		const k = key(nodes.get(cur));
		if (seen.has(k)) continue;
		seen.add(k);
		incl.set(k, (incl.get(k) ?? 0) + count);
	}
}
const fmt = (m: Map<string, number>) =>
	[...m].sort((a, b) => b[1] - a[1]).slice(0, Number(topN)).map(([k, v]) => `${((100 * v) / total).toFixed(1).padStart(5)}%  ${k}`).join('\n');
console.log(`samples=${total}\n--- self ---\n${fmt(self)}\n--- inclusive ---\n${fmt(incl)}`);
