import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseForESLint } from '/home/user/strata/node_modules/eslint-parser-oxc';
const root = '/home/user/strata/src';
const files: string[] = [];
const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.ts')) files.push(p); } };
walk(root);
const counts = new Map<string, number>(); let total = 0; let dbTotal = 0;
for (const f of files) {
	const src = readFileSync(f, 'utf8');
	const { ast } = parseForESLint(src, { filePath: f } as any) as any;
	let n = 0;
	const visit = (node: any, parent?: any) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) { for (const x of node) visit(x, parent); return; }
		if (typeof node.type === 'string' && (node.type === 'TSAsExpression' || node.type === 'TSTypeAssertion')) {
			const t = node.typeAnnotation;
			const isConst = t?.type === 'TSTypeReference' && t.typeName?.name === 'const';
			const isUnknown = t?.type === 'TSUnknownKeyword';
			const parentDouble = parent && (parent.type === 'TSAsExpression') && node === parent.expression && isUnknown;
			if (!isConst && !isUnknown) n++;
		}
		for (const k of Object.keys(node)) if (k !== 'parent') visit(node[k], node);
	};
	visit(ast);
	if (n) { counts.set(f.replace(root + '/', ''), n); total += n; if (f.includes('/core/database/')) dbTotal += n; }
}
console.log('total single+double casts (approx):', total, ' in src/core/database:', dbTotal);
for (const [f, n] of [...counts].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(String(n).padStart(3), f);
