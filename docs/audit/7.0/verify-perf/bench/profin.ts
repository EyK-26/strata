// Self-time breakdown of samples whose innermost categorized frame is in a given dist line range.
const [file, urlPart, lo, hi] = process.argv.slice(2);
const prof = JSON.parse(await Bun.file(file!).text());
const nodes = new Map<number, any>(); for (const n of prof.nodes) nodes.set(n.id, n);
const parent = new Map<number, number>(); for (const n of prof.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
const inRange = (n: any) => n.callFrame.url.endsWith(urlPart!) && n.callFrame.lineNumber + 1 >= Number(lo) && n.callFrame.lineNumber + 1 < Number(hi);
const m = new Map<string, number>(); let total = 0, hit = 0;
for (const s of prof.samples) { total++; let owner: any; for (let id: number | undefined = s; id !== undefined; id = parent.get(id)) { const n = nodes.get(id); if (n.callFrame.url.includes('/dist/')) { owner = n; break; } }
	if (owner && inRange(owner)) { hit++; const leaf = nodes.get(s); const k = `${owner.callFrame.functionName || '(anon)'}:${owner.callFrame.lineNumber + 1} <- self ${leaf.callFrame.functionName || '(anon)'}`; m.set(k, (m.get(k) ?? 0) + 1); } }
console.log(`range share=${((100 * hit) / total).toFixed(1)}%`);
for (const [k, v] of [...m].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(`${((100 * v) / total).toFixed(1).padStart(5)}%  ${k}`);
