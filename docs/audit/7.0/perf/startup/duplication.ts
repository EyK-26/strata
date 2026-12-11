// Count how many dist JS files inline each source module (Bun bundle "// <path>" markers) and the bytes duplicated.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
const root = process.argv[2]!;
const files: string[] = [];
const walk = (d: string) => { for (const e of readdirSync(d)) { const p = join(d, e); statSync(p).isDirectory() ? walk(p) : files.push(p); } };
walk(root);
let js = 0, dts = 0, other = 0;
const modules = new Map<string, { count: number; bytes: number; files: string[] }>();
for (const f of files) {
	const size = statSync(f).size;
	if (f.endsWith('.d.ts')) { dts += size; continue; }
	if (!f.endsWith('.js')) { other += size; continue; }
	js += size;
	const text = readFileSync(f, 'utf8');
	const parts = text.split(/^\/\/ (\.\.\/\.\.\/src\/[^\n]+|src\/[^\n]+)$/m);
	for (let i = 1; i < parts.length; i += 2) {
		const key = parts[i]!.replace(/^(\.\.\/)+/, '');
		const bytes = Buffer.byteLength(parts[i + 1] ?? '');
		const m = modules.get(key) ?? { count: 0, bytes: 0, files: [], all: [] as number[] } as any;
		m.count++;
		m.all.push(bytes);
		m.bytes = Math.min(m.bytes || Infinity, bytes);
		m.files.push(relative(root, f));
		modules.set(key, m);
	}
}
let unique = 0, duplicated = 0, chunked = 0;
for (const m of modules.values() as any) { unique += m.bytes; const sum = m.all.reduce((a: number, b: number) => a + b, 0); chunked += sum; duplicated += sum - m.bytes; }
console.log(`bytes inside module chunks=${(chunked/1024).toFixed(0)}KB`);
const kb = (n: number) => `${(n / 1024).toFixed(0)}KB`;
console.log(`${root}: files=${files.length} js=${kb(js)} d.ts=${kb(dts)} other=${kb(other)} | source modules=${modules.size}, unique inlined bytes=${kb(unique)}, extra copies=${kb(duplicated)} (${((100 * duplicated) / js).toFixed(0)}% of JS)`);
const top = [...modules].filter(([, m]) => m.count > 1).sort((a, b) => (b[1].count - 1) * b[1].bytes - (a[1].count - 1) * a[1].bytes).slice(0, 12);
for (const [k, m] of top) console.log(`  ${k.padEnd(60)} copies=${m.count} size=${kb(m.bytes)} extra=${kb((m.count - 1) * m.bytes)}`);
