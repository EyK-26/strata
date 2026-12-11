// PERF-06: Redis throttle connections per wrapApi route and double counting (private Redis 6397).
import { RedisClient } from 'bun';
import { fixture, buildApplicationRoutes } from './fixture';
console.log = () => {};
const REDIS = 'redis://127.0.0.1:6397';
process.env.VP_REDIS_URL = REDIS; process.env.RATE_LIMIT_PER_MINUTE = '10';
const N = Number(process.argv[2] ?? 50);
const h = async () => Response.json({ ok: true });
const app = fixture({ routes: (d: any, m: any, o: any) => buildApplicationRoutes(d, [...m, { name: 'bench', routes: ({ kernel }: any) => {
	const map: Record<string, unknown> = { '/api/plain': { GET: h } };
	for (let i = 0; i < N; i++) map[`/api/w${i}`] = { GET: kernel.wrapApi(h) };
	return map;
} }], o) });
Object.assign(process.env, { APP_KEY_PREFIX: 'strata:audit:verify-perf' });
const raw = new RedisClient(REDIS); await raw.send('FLUSHDB', []);
const clients = async () => String(await raw.send('CLIENT', ['LIST'])).trim().split('\n').length - 1; // minus this client
const s = await app.createAppServer({ migrate: false, server: { port: 0, native: { hostname: '127.0.0.1' } } });
const base = `http://127.0.0.1:${s.server.port}`;
const c0 = await clients();
for (let i = 0; i < N; i++) { const r = await fetch(`${base}/api/w${i}`); await r.arrayBuffer(); }
const c1 = await clients();
const statuses = async (path: string) => { const out: number[] = []; for (let i = 0; i < 12; i++) { const r = await fetch(base + path); await r.arrayBuffer(); out.push(r.status); } return out.join(' '); };
const plain = await statuses('/api/plain');
const wrapped = await statuses('/api/w0');
process.stderr.write(`redis clients after boot=${c0}, after ${N} wrapApi routes hit once=${c1}\nlimit 10/min, 12 requests: plain module route: ${plain}\n                            wrapApi route:      ${wrapped}\n`);
await raw.send('FLUSHDB', []);
process.exit(0);
