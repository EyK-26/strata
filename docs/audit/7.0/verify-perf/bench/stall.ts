// PERF-10: server stdout is a pipe nobody reads; count answered requests (2 s timeout each).
const p = Bun.spawn(['bun', `${import.meta.dir}/srv-strata.ts`], { env: { ...process.env }, stdout: 'pipe', stderr: 'pipe' });
const rd = p.stderr.getReader(); let buf = '';
while (!/PORT=/.test(buf)) { const { value } = await rd.read(); buf += new TextDecoder().decode(value); }
const port = /PORT=(\d+)/.exec(buf)![1];
let ok = 0; let stalledAt = -1;
for (let i = 0; i < 2000; i++) {
	try { const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(2000) }); await r.arrayBuffer(); ok++; } catch { stalledAt = i + 1; break; }
}
// now drain stdout and check the server recovers
const reader = p.stdout.getReader(); let drained = 0; const drain = (async () => { for (;;) { const { value, done } = await reader.read(); if (done) break; drained += value.length; } })();
await Bun.sleep(300);
let after = 'n/a'; try { const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(2000) }); after = String(r.status); } catch (e) { after = 'timeout'; }
console.log(`answered=${ok} stalled at request #${stalledAt}; after draining stdout (${drained} bytes): ${after}`);
p.kill(); void drain; process.exit(0);
