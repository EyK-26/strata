// Spawn a server variant, run the load generator R times against it, print median and spread.
// Usage: bun run.ts <label> <server.ts> <path> [env JSON] [headers JSON] [reps=3] [conc=64] [secs=8]
const [label, serverFile, path, envJson = '{}', headersJson = '{}', reps = '3', conc = '64', secs = '8'] = process.argv.slice(2);
const dir = import.meta.dir;
const server = Bun.spawn(['bun', `${dir}/${serverFile}`], {
	env: { ...process.env, ...JSON.parse(envJson) },
	stdout: 'pipe',
	stderr: 'inherit',
});
const reader = server.stdout.getReader();
let buffered = '';
let port = '';
let bootLine = '';
while (!port) {
	const { value, done } = await reader.read();
	if (done) throw new Error('server exited');
	buffered += new TextDecoder().decode(value);
	const m = buffered.match(/PORT=(\d+)[^\n]*/);
	if (m) {
		port = m[1]!;
		bootLine = m[0];
	}
}
(async () => { for (;;) { const { done } = await reader.read(); if (done) break; } })();
const results: { rps: number; p50: number; p99: number; statuses: unknown }[] = [];
for (let i = 0; i < Number(reps); i++) {
	const p = Bun.spawn(['bun', `${dir}/load.ts`, `http://127.0.0.1:${port}${path}`, conc, secs, '2', headersJson], { stdout: 'pipe' });
	const out = await new Response(p.stdout).text();
	results.push(JSON.parse(out.trim()));
}
server.kill();
const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const rps = results.map((r) => r.rps);
const p50 = results.map((r) => r.p50);
const p99 = results.map((r) => r.p99);
console.log(
	`${label.padEnd(34)} rps median=${med(rps)} [${Math.min(...rps)}..${Math.max(...rps)}]  p50=${med(p50)}ms [${Math.min(...p50)}..${Math.max(...p50)}]  p99=${med(p99)}ms [${Math.min(...p99)}..${Math.max(...p99)}]  statuses=${JSON.stringify(results.map((r) => r.statuses))} | ${bootLine}`,
);
