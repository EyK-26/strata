// PERF-05: memory API throttle (no REDIS_URL) with 10,100 distinct forwarded client addresses.
import { fixture, buildApplicationRoutes } from './fixture';
console.log = () => {};
process.env.TRUST_FORWARDED_FOR = 'true'; process.env.RATE_LIMIT_PER_MINUTE = '60';
const app = fixture({ routes: (d: any, m: any, o: any) => buildApplicationRoutes(d, [...m, { name: 'bench', routes: () => ({ '/api/ping': { GET: async () => Response.json({ ok: true }) } }) }], o) });
const s = await app.createAppServer({ migrate: false, server: { port: 0, native: { hostname: '127.0.0.1' } } });
const url = `http://127.0.0.1:${s.server.port}/api/ping`;
const statuses: number[] = [];
for (let i = 0; i < 10100; i++) {
	const ip = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
	const r = await fetch(url, { headers: { 'x-forwarded-for': ip } }); await r.arrayBuffer(); statuses.push(r.status);
}
const first503 = statuses.indexOf(503);
const runs: string[] = []; let cur = statuses[0]!, n = 0;
for (const st of statuses) { if (st === cur) n++; else { runs.push(`${cur}x${n}`); cur = st; n = 1; } } runs.push(`${cur}x${n}`);
const fresh = await fetch(url, { headers: { 'x-forwarded-for': '192.168.77.1' } });
process.stderr.write(`statuses: ${runs.join(', ')}; first 503 at client #${first503 + 1}; fresh client after: ${fresh.status} ${(await fresh.text()).slice(0, 80)}\n`);
process.exit(0);
