// Same export name, different runtime identity across subpaths (bundled copies).
const WT = '/tmp/claude-0/s/584444167283/scratchpad/audit/dx/wt/packages';
const byName = new Map<string, Map<unknown, string[]>>();
for (const pkg of ['strata-core', 'strata-bootstrap']) {
  const manifest = await Bun.file(`${WT}/${pkg}/package.json`).json();
  for (const [key, entry] of Object.entries<any>(manifest.exports)) {
    const file = typeof entry === 'string' ? entry : entry.import ?? entry.default;
    if (!file?.endsWith('.js')) continue;
    const mod = await import(`${WT}/${pkg}/${file}`);
    for (const [name, value] of Object.entries(mod)) {
      if (name === 'default' || typeof value !== 'function') continue;
      const m = byName.get(name) ?? new Map(); byName.set(name, m);
      const list = m.get(value) ?? []; list.push(`${pkg.replace('strata-','')}:${key}`); m.set(value, list);
    }
  }
}
const dup = [...byName].filter(([, m]) => m.size > 1);
console.log('function/class names with >1 distinct runtime identity:', dup.length);
for (const [name, m] of dup.slice(0, 40)) console.log(name, [...m.values()].map(v => v.join(',')).join('  |  '));
const classes = dup.filter(([n]) => /^[A-Z][a-z]/.test(n) && /Error$/.test(n));
console.log('Error classes with copies:', classes.map(([n]) => n).join(', '));
