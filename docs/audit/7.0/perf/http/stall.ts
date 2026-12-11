// Strata server whose stdout is a pipe nobody reads (a stalled log shipper): does it keep serving?
const server = Bun.spawn(['bun', `${import.meta.dir}/server-strata.ts`], { env: { ...process.env, BUN_OPTIONS: '' }, stdout: 'pipe', stderr: 'inherit' });
const reader = server.stdout.getReader();
let buf = '';
while (!/PORT=(\d+)/.test(buf)) buf += new TextDecoder().decode((await reader.read()).value);
const port = /PORT=(\d+)/.exec(buf)![1];
// stop reading stdout from here on
let ok = 0;
for (let i = 0; i < 3000; i++) {
	const r = await Promise.race([fetch(`http://127.0.0.1:${port}/api/ping`).then((x) => x.arrayBuffer().then(() => x.status)), Bun.sleep(2000).then(() => 'timeout')]);
	if (r !== 200) { console.log(`request #${i + 1}: ${r} (after ${ok} successful requests; each wrote one ~230-byte JSON log line)`); break; }
	ok++;
}
if (ok === 3000) console.log('served all 3000');
server.kill();
process.exit(0);
