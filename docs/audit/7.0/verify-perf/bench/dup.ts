// PERF-12: bytes of repeated source-module copies across a package's dist JS files.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
const root = process.argv[2]!;
const files: string[] = [];
const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.js')) files.push(p); } };
walk(root);
let total = 0; const copies = new Map<string, number[]>();
for (const f of files) {
	const text = readFileSync(f, 'utf8'); total += Buffer.byteLength(text);
	const parts = text.split(/^(\/\/ (?:\.\.\/)+src\/[^\n]+)$/m);
	for (let i = 1; i < parts.length; i += 2) { const mod = parts[i]!.replace(/^\/\/ (\.\.\/)+/, ''); const size = Buffer.byteLength(parts[i + 1] ?? ''); const xs = copies.get(mod) ?? []; xs.push(size); copies.set(mod, xs); }
}
let unique = 0, repeated = 0; const top: [string, number][] = [];
for (const [m, xs] of copies) { const max = Math.max(...xs); unique += max; repeated += xs.reduce((a, b) => a + b, 0) - max; top.push([m, xs.length]); }
top.sort((a, b) => b[1] - a[1]);
console.log(`${root.replace(/.*@getstrata\//, '')}: ${files.length} JS files, ${(total / 1024).toFixed(0)} KB; module copies: unique ${(unique / 1024).toFixed(0)} KB, repeated ${(repeated / 1024).toFixed(0)} KB (${((100 * repeated) / total).toFixed(0)}% of JS); most copied: ${top.slice(0, 5).map(([m, n]) => `${m.replace('src/', '')} x${n}`).join(', ')}`);
