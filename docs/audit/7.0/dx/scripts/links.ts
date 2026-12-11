// Check relative links and anchors in README.md, docs/*.md and package READMEs.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
const root = '/home/user/strata';
const files = ['README.md', ...[...new Bun.Glob('docs/*.md').scanSync(root)], ...[...new Bun.Glob('packages/*/README.md').scanSync(root)]];
const slug = (h: string) => h.trim().toLowerCase().replace(/[`*_]/g, '').replace(/[^\p{L}\p{N} -]/gu, '').replace(/ /g, '-');
const anchors = (file: string) => new Set(readFileSync(file, 'utf8').split('\n').filter(l => /^#{1,6} /.test(l)).map(l => slug(l.replace(/^#+ /, ''))));
let bad = 0;
for (const f of files) {
  const text = readFileSync(join(root, f), 'utf8');
  for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    const link = m[1]!;
    if (/^(https?:|mailto:)/.test(link)) continue;
    const [path, anchor] = link.split('#');
    const target = path ? resolve(dirname(join(root, f)), path) : join(root, f);
    if (!existsSync(target)) { console.log(`${f}: missing target ${link}`); bad++; continue; }
    if (anchor && target.endsWith('.md') && !anchors(target).has(anchor)) { console.log(`${f}: missing anchor ${link}`); bad++; }
  }
}
console.log('files', files.length, 'broken', bad);
