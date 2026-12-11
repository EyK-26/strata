// PERF-10: server stdout piped into `sleep` (a reader that never reads). Count answered requests.
import { readFileSync, existsSync, rmSync } from 'node:fs';
const portFile = `${import.meta.dir}/../tmpapps/stall-port-${process.pid}.txt`;
const sh = Bun.spawn(['sh', '-c', `exec bun ${import.meta.dir}/srv-strata.ts 2>${portFile} | sleep 60`], { env: { ...process.env }, stdout: 'ignore', stderr: 'inherit' });
let port = '';
for (let i = 0; i < 200 && !port; i++) { await Bun.sleep(50); if (existsSync(portFile)) port = /PORT=(\d+)/.exec(readFileSync(portFile, 'utf8'))?.[1] ?? ''; }
let ok = 0; let stalledAt = -1;
for (let i = 0; i < 3000; i++) {
	try { const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(2000) }); await r.arrayBuffer(); ok++; } catch { stalledAt = i + 1; break; }
}
let health = 'n/a';
try { const r = await fetch(`http://127.0.0.1:${port}/api/r0/1`, { signal: AbortSignal.timeout(2000) }); health = String(r.status); } catch { health = 'timeout'; }
console.log(`answered=${ok}, first timeout at request #${stalledAt}; another route afterwards: ${health}`);
Bun.spawnSync(['pkill', '-f', `${import.meta.dir}/srv-strata.ts`]); sh.kill(); rmSync(portFile, { force: true }); process.exit(0);
