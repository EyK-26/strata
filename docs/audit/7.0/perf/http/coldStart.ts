// Wall time from spawn to "listening" for a server script (median of 7).
const [file, envJson = '{}'] = process.argv.slice(2);
const xs: number[] = [];
let line = '';
for (let i = 0; i < 7; i++) {
	const t0 = performance.now();
	const p = Bun.spawn(['bun', `${import.meta.dir}/${file}`], { env: { ...process.env, BUN_OPTIONS: '', BENCH_SILENT: '1', ...JSON.parse(envJson) }, stdout: 'pipe' });
	const reader = p.stdout.getReader();
	let buf = '';
	while (!/PORT=\d+[^\n]*\n/.test(buf)) { const { value, done } = await reader.read(); if (done) break; buf += new TextDecoder().decode(value); }
	xs.push(performance.now() - t0);
	line = buf.trim();
	p.kill();
	await p.exited;
}
xs.sort((a, b) => a - b);
console.log(`${file} ${envJson}: spawn->listening median=${xs[3]!.toFixed(0)}ms [${xs[0]!.toFixed(0)}..${xs[6]!.toFixed(0)}] (${line})`);
