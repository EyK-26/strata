// PERF-11: fresh-process import time per specifier, 9 runs, median [min..max].
import { stats } from './fixture';
for (const spec of process.argv.slice(2)) {
	const ms: number[] = []; const rss: number[] = [];
	for (let i = 0; i < 9; i++) { const p = Bun.spawnSync(['bun', `${import.meta.dir}/importOne.ts`, spec], { env: { ...process.env } }); const o = JSON.parse(p.stdout.toString().trim()); ms.push(o.ms); rss.push(o.rssMB); }
	console.log(`${spec.padEnd(48)} ms=${stats(ms).fmt(1)} +RSS=${stats(rss).med.toFixed(0)}MB`);
}
