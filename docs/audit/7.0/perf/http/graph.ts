// Which compiled @getstrata dist files does an app entry statically pull in, and how many source modules appear twice?
import { readFileSync, statSync } from 'node:fs';
const entry = process.argv[2] ?? './server-strata.ts';
const result = await Bun.build({ entrypoints: [entry], target: 'bun', metafile: true, external: ['@opentelemetry/*', 'eta', 'mysql2', '@node-saml/*', '@xmldom/*'] } as any);
const meta = (result as any).metafile;
if (!meta) { console.log('no metafile support', Object.keys(result)); process.exit(1); }
const inputs = Object.keys(meta.inputs).filter((k) => k.includes('@getstrata/') && k.endsWith('.js'));
let bytes = 0, dupBytes = 0;
const seen = new Map<string, number>();
for (const rel of inputs) {
	const f = rel.startsWith('/') ? rel : `${process.cwd()}/${rel}`;
	bytes += statSync(f).size;
	const parts = readFileSync(f, 'utf8').split(/^\/\/ (\.\.\/\.\.\/src\/[^\n]+)$/m);
	for (let i = 1; i < parts.length; i += 2) {
		const n = (seen.get(parts[i]!) ?? 0) + 1;
		seen.set(parts[i]!, n);
		if (n > 1) dupBytes += Buffer.byteLength(parts[i + 1] ?? '');
	}
}
const dups = [...seen].filter(([, n]) => n > 1);
console.log(`${entry}: @getstrata dist files=${inputs.length} bytes=${(bytes / 1024).toFixed(0)}KB; source modules present more than once=${dups.length}/${seen.size}, duplicate bytes=${(dupBytes / 1024).toFixed(0)}KB`);
console.log(dups.sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, n]) => `  ${k.replace('../../', '')} x${n}`).join('\n'));
