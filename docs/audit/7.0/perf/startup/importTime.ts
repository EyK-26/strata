// Fresh-process import time for package entry points (median of N runs), measured inside the child.
const specs = process.argv.slice(2);
const N = 9;
const dir = import.meta.dir;
for (const spec of specs) {
	const xs: number[] = [];
	const rss: number[] = [];
	for (let i = 0; i < N; i++) {
		const code = `const t=performance.now(); await import(${JSON.stringify(spec)}); const d=performance.now()-t; console.log(JSON.stringify({d, rss: process.memoryUsage().rss}))`;
		const p = Bun.spawnSync(['bun', '-e', code], { cwd: dir, env: { ...process.env, BUN_OPTIONS: '' } });
		const out = JSON.parse(p.stdout.toString().trim().split('\n').at(-1)!);
		xs.push(out.d);
		rss.push(out.rss / 1048576);
	}
	xs.sort((a, b) => a - b);
	rss.sort((a, b) => a - b);
	console.log(`${spec.padEnd(44)} import median=${xs[4]!.toFixed(1)}ms [${xs[0]!.toFixed(1)}..${xs[8]!.toFixed(1)}]  rss median=${rss[4]!.toFixed(1)}MB`);
}
