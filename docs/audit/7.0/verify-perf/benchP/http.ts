// Spawn a server, drive it with P client processes x C connections, 3 reps.
// Reports rps, client p50/p99 and server CPU per request (utime+stime from /proc during the window).
// Usage: bun http.ts <label> <server.ts> [envJSON] [P=2] [C per proc=32] [secs=8] [reps=3] [path=/api/ping]
import { readFileSync } from 'node:fs';
const [label, file, envJson = '{}', P = '2', C = '32', secs = '8', reps = '3', path = '/api/ping'] = process.argv.slice(2);
const dir = import.meta.dir;
const server = Bun.spawn(['bun', `${dir}/${file}`], { env: { ...process.env, ...JSON.parse(envJson) }, stdout: 'ignore', stderr: 'pipe' });
const rd = server.stderr.getReader(); let buf = ''; let port = ''; let boot = '';
while (!port) { const { value, done } = await rd.read(); if (done) throw new Error('server exited: ' + buf); buf += new TextDecoder().decode(value); const m = buf.match(/PORT=(\d+)[^\n]*/); if (m) { port = m[1]!; boot = m[0]; } }
(async () => { for (;;) { const { done, value } = await rd.read(); if (done) break; const t = new TextDecoder().decode(value); if (/error/i.test(t)) process.stderr.write(t); } })();
const cpu = () => { const f = readFileSync(`/proc/${server.pid}/stat`, 'utf8').split(') ')[1]!.split(' '); return (Number(f[11]) + Number(f[12])) * 10; }; // ms (CLK_TCK=100)
const out: { rps: number; p50: number; p99: number; cpuUs: number; st: unknown }[] = [];
for (let i = 0; i < Number(reps); i++) {
	const procs = Array.from({ length: Number(P) }, () => Bun.spawn(['bun', `${dir}/client.ts`, `http://127.0.0.1:${port}${path}`, C, secs, '2'], { stdout: 'pipe' }));
	const readers = procs.map((p) => p.stdout.getReader());
	// wait for all clients to finish warm-up
	const texts = procs.map(() => '');
	await Promise.all(readers.map(async (r, k) => { while (!texts[k]!.includes('GO\n')) { const { value } = await r.read(); texts[k] += new TextDecoder().decode(value); } }));
	const c0 = cpu();
	const res = await Promise.all(readers.map(async (r, k) => { for (;;) { const { value, done } = await r.read(); if (done) break; texts[k] += new TextDecoder().decode(value); } return JSON.parse(texts[k]!.split('GO\n')[1]!.trim()); }));
	const c1 = cpu();
	const n = res.reduce((a, r) => a + r.n, 0); const s = Math.max(...res.map((r) => r.secs));
	out.push({ rps: n / s, p50: Math.max(...res.map((r) => r.p50)), p99: Math.max(...res.map((r) => r.p99)), cpuUs: ((c1 - c0) * 1000) / n, st: res.map((r) => r.st) });
}
server.kill();
const f = (xs: number[], d = 0) => { const s = [...xs].sort((a, b) => a - b); const m = s[Math.floor(s.length / 2)]!; const noisy = (s.at(-1)! - s[0]!) / m > 0.2 ? ' NOISY' : ''; return `${m.toFixed(d)} [${s[0]!.toFixed(d)}..${s.at(-1)!.toFixed(d)}]${noisy}`; };
console.log(`${label.padEnd(26)} rps=${f(out.map((o) => o.rps))} p50ms=${f(out.map((o) => o.p50), 2)} p99ms=${f(out.map((o) => o.p99), 2)} serverCPU/req=${f(out.map((o) => o.cpuUs), 1)}us st=${JSON.stringify(out[0]!.st)} | ${boot}`);
