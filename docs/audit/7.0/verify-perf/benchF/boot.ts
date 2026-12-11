// PERF-07: boot time (defineApp -> listening) vs number of routes, fresh process per run, 3 runs.
import { stats } from './fixture';
for (const n of (process.argv[2] ?? '100,1000,2000,5000').split(',').map(Number)) {
	const xs: number[] = []; let rss = '';
	for (let r = 0; r < 3; r++) {
		const p = Bun.spawn(['bun', `${import.meta.dir}/srv-strata.ts`], { env: { ...process.env, VP_ROUTES: String(n) }, stdout: 'ignore', stderr: 'pipe' });
		const rd = p.stderr.getReader(); let buf = '';
		while (!/BOOT_MS=/.test(buf)) { const { value, done } = await rd.read(); if (done) break; buf += new TextDecoder().decode(value); }
		const m = /BOOT_MS=([\d.]+) RSS_MB=([\d.]+)/.exec(buf); xs.push(Number(m?.[1])); rss = m?.[2] ?? '?'; p.kill(); await p.exited;
	}
	console.log(`routes=${String(n).padStart(5)} boot ms=${stats(xs).fmt(0)} RSS=${rss}MB`);
}
