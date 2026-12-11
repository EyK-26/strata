// Run from the generated app: values exported under more than one name across installed package subpaths.
const byValue = new Map<unknown, Set<string>>();
const subpathsOf = new Map<string, string[]>();
for (const pkg of ['@getstrata/core', '@getstrata/bootstrap']) {
  const manifest = await Bun.file(`node_modules/${pkg}/package.json`).json();
  for (const key of Object.keys(manifest.exports)) {
    const spec = key === '.' ? pkg : `${pkg}/${key.slice(2)}`;
    let mod: Record<string, unknown>;
    try { mod = await import(spec); } catch (e) { console.log('IMPORT FAIL', spec, String(e).slice(0, 160)); continue; }
    for (const [name, value] of Object.entries(mod)) {
      if (name === 'default' || value === null || (typeof value !== 'function' && typeof value !== 'object')) continue;
      if (!byValue.has(value)) byValue.set(value, new Set());
      byValue.get(value)!.add(name);
      const where = subpathsOf.get(name) ?? []; if (!where.includes(spec)) where.push(spec); subpathsOf.set(name, where);
    }
  }
}
for (const names of byValue.values()) if (names.size > 1) console.log('ALIAS:', [...names].join(' = '));
const identities = new Map<string, Set<unknown>>();
for (const [value, names] of byValue) for (const n of names) { const s = identities.get(n) ?? new Set(); s.add(value); identities.set(n, s); }
const split = [...identities].filter(([, s]) => s.size > 1).map(([n]) => n);
console.log('same name, different value:', split.length, split.slice(0, 30).join(' '));
