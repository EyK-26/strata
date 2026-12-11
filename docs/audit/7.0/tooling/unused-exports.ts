// Heuristic: exported names from src/** that no other file in the repository mentions (word match).
// Reports names referenced nowhere else, and names referenced only from tests/.
import { relative } from 'node:path';
const ROOT = '/home/user/strata';
const t = new Bun.Transpiler({ loader: 'ts' });
const corpusGlobs = ['src/**/*.ts', 'packages/*/src/**/*.ts', 'packages/*/index.ts', 'packages/*/cli.ts', 'packages/strata-starter/templates/**/*', 'templates/**/*', 'tests/**/*.ts', 'scripts/**/*.ts', 'frontend/**/*.ts', 'sdk/**/*.ts'];
const corpus = new Map<string, string>();
for (const g of corpusGlobs) for await (const p of new Bun.Glob(g).scan({ cwd: ROOT, dot: false })) {
	if (p.includes('node_modules') || p.includes('/dist/')) continue;
	try { corpus.set(p, await Bun.file(`${ROOT}/${p}`).text()); } catch {}
}
// Public subpath modules: every export is public API.
const corePkg = JSON.parse(await Bun.file(`${ROOT}/packages/strata-core/package.json`).text());
const bootPkg = JSON.parse(await Bun.file(`${ROOT}/packages/strata-bootstrap/package.json`).text());
const idx = new Set(['database','database/schema','events','events/outbox','http','notifications','queue','view','pagination','providers']);
const publicModules = new Set<string>();
for (const [pkg, layer] of [[corePkg, 'core'], [bootPkg, 'bootstrap']] as const) for (const k of Object.keys(pkg.exports)) {
	if (k === '.') continue; const s = k.slice(2);
	publicModules.add(`src/${layer}/${idx.has(s) ? `${s}/index` : s === 'database/seeders' ? 'database/seeders/runner' : s === 'database/migrations' ? 'database/migrations/runner' : s}.ts`);
}
const rootApi = (corpus.get('src/framework/public-api.ts') ?? '') + (corpus.get('src/bootstrap/public-api.ts') ?? '');
const none: string[] = []; const testsOnly: string[] = [];
for (const [file, text] of corpus) {
	if (!file.startsWith('src/') || file.endsWith('.d.ts')) continue;
	if (publicModules.has(file)) continue;
	let exports: string[] = [];
	try { exports = t.scan(t.transformSync(text)).exports; } catch { continue; }
	for (const name of exports) {
		if (name === 'default') continue;
		if (new RegExp(`\\b${name}\\b`).test(rootApi)) continue; // re-exported by a package root
		const re = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`);
		const users = [...corpus].filter(([p, s]) => p !== file && re.test(s)).map(([p]) => p);
		if (users.length === 0) none.push(`${file}: ${name}`);
		else if (users.every((p) => p.startsWith('tests/'))) testsOnly.push(`${file}: ${name}  (${users.length} test files)`);
	}
}
console.log(`== runtime exports referenced by no other file (${none.length})`); for (const l of none) console.log(l);
console.log(`== runtime exports referenced only by tests (${testsOnly.length})`); for (const l of testsOnly) console.log(l);
