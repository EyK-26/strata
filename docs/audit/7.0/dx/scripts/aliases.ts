// Find values exported under more than one name across @getstrata/core and @getstrata/bootstrap (built dist).
const WT = '/tmp/claude-0/s/584444167283/scratchpad/audit/dx/wt/packages';
const byValue = new Map<unknown, Set<string>>();
let subpaths = 0;
for (const pkg of ['strata-core', 'strata-bootstrap']) {
  const manifest = await Bun.file(`${WT}/${pkg}/package.json`).json();
  for (const [key, entry] of Object.entries<any>(manifest.exports)) {
    if (key.includes('*') || key === './package.json') continue;
    const file = typeof entry === 'string' ? entry : entry.import ?? entry.default;
    if (!file?.endsWith('.js')) continue;
    let mod: Record<string, unknown>;
    try { mod = await import(`${WT}/${pkg}/${file}`); } catch (e) { console.log('IMPORT FAIL', pkg, key, String(e).slice(0, 200)); continue; }
    subpaths++;
    for (const [name, value] of Object.entries(mod)) {
      if (value === null || (typeof value !== 'function' && typeof value !== 'object')) continue;
      if (!byValue.has(value)) byValue.set(value, new Set());
      byValue.get(value)!.add(name);
    }
  }
}
const aliases = [...byValue.values()].filter((names) => names.size > 1 && !(names.size === 2 && names.has('default')));
console.log('subpaths imported', subpaths, 'distinct values', byValue.size, 'values with >1 export name', aliases.length);
for (const names of aliases) console.log([...names].filter(n => n !== 'default').join(' = '));
