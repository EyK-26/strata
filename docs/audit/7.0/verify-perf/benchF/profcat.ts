// Attribute each CPU sample to the innermost frame that matches a category (leaf upward).
const [file] = process.argv.slice(2);
const prof = JSON.parse(await Bun.file(file!).text());
const nodes = new Map<number, any>(); for (const n of prof.nodes) nodes.set(n.id, n);
const parent = new Map<number, number>(); for (const n of prof.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
function cat(n: any): string | undefined {
	const f = n.callFrame.functionName; const url: string = n.callFrame.url; const line = n.callFrame.lineNumber + 1;
	if (url.endsWith('contracts/token.js')) return 'token validation';
	if (url.endsWith('runtime/application.js')) {
		if (['publish', 'makeSnapshot', 'view'].includes(f)) return 'snapshot publish (view+freeze)';
		if (line >= 878 && line < 1283) return 'journal (groups, finalize, prune, blocked)';
		if (line >= 86 && line < 338) return 'per-execution service graph init';
		return 'execution engine (context, tasks, frames)';
	}
	if (url.endsWith('contracts/container.js')) return 'per-execution service graph init';
	if (url.includes('/bootstrap/dist/')) return 'bootstrap glue (persistence, route, auth snapshot)';
	if (/http\/(cors|securityHeaders|bodySizeLimit|metrics|csrf|memoryThrottle|throttle|routeMiddleware|response)/.test(url) || /tracing|logging/.test(url)) return 'middleware: ' + url.replace(/.*entries\//, '').replace('.js', '');
	if (url.includes('/core/dist/index.js')) return 'core root bundle (request id, logger, misc)';
	if (url.includes('/core/dist/')) return 'core other: ' + url.replace(/.*entries\//, '');
	return undefined;
}
const counts = new Map<string, number>(); let total = 0;
for (const s of prof.samples) {
	total++;
	let c: string | undefined; let first = nodes.get(s);
	for (let id: number | undefined = s; id !== undefined; id = parent.get(id)) { c = cat(nodes.get(id)); if (c) break; }
	if (!c) c = (first.callFrame.functionName === '(garbage collector)' || first.callFrame.functionName === 'gc') ? 'GC' : first.callFrame.functionName === '(idle)' ? 'idle' : 'other (runtime/native/bench)';
	counts.set(c, (counts.get(c) ?? 0) + 1);
}
for (const [k, v] of [...counts].sort((a, b) => b[1] - a[1])) console.log(`${((100 * v) / total).toFixed(1).padStart(5)}%  ${k}`);
console.log(`samples=${total}`);
