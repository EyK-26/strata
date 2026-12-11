// After a full app boot, list which compiled dist files were loaded and how many source modules load twice.
import { readFileSync, statSync } from 'node:fs';
process.env.BENCH_SILENT = '1';
process.env.BENCH_EXIT_AFTER = '';
await import('./server-strata.ts');
const reg: Map<string, unknown> = (globalThis as any).Loader.registry;
const files = [...reg.keys()].filter((k) => k.includes('/@getstrata/') && k.endsWith('.js'));
let bytes = 0;
const seen = new Map<string, number>();
let dupBytes = 0;
for (const f of files) {
	const text = readFileSync(f, 'utf8');
	bytes += statSync(f).size;
	const parts = text.split(/^\/\/ (\.\.\/\.\.\/src\/[^\n]+)$/m);
	for (let i = 1; i < parts.length; i += 2) {
		const key = parts[i]!;
		const n = (seen.get(key) ?? 0) + 1;
		seen.set(key, n);
		if (n > 1) dupBytes += Buffer.byteLength(parts[i + 1] ?? '');
	}
}
const dups = [...seen].filter(([, n]) => n > 1);
console.error(`loaded @getstrata dist files=${files.length} bytes=${(bytes / 1024).toFixed(0)}KB; source modules loaded more than once=${dups.length}, duplicate bytes parsed=${(dupBytes / 1024).toFixed(0)}KB`);
console.error(dups.slice(0, 15).map(([k, n]) => `${k.replace('../../', '')} x${n}`).join('\n'));
process.exit(0);
