// PERF-02 in-process cost per request (no sockets), sequential. 5 reps, median [min..max].
import { fixture, buildApplicationRoutes, stats } from './fixture';
const realLog = console.log; console.log = () => {};
const handler = async () => Response.json({ ok: true, at: 1 });
const app = fixture({ routes: (d: any, m: any, o: any) => buildApplicationRoutes(d, [...m, { name: 'bench', routes: () => ({ '/api/ping': { GET: handler } }) }], o) });
const boot = await app.bootstrapApp({ migrate: false });
const route = boot.routes['/api/ping'].GET as (r: Request) => Promise<Response>;
const env = { kind: 'request', actor: { kind: 'system', policy: 'bench' } } as const;
async function measure(label: string, n: number, fn: () => Promise<unknown>) {
	for (let i = 0; i < 3000; i++) await fn();
	const xs: number[] = [];
	for (let r = 0; r < 5; r++) { Bun.gc(true); const t = performance.now(); for (let i = 0; i < n; i++) await fn(); xs.push(((performance.now() - t) * 1000) / n); }
	realLog(`${label.padEnd(40)} us/op=${stats(xs).fmt(1)}`);
}
const only = process.argv[2];
if (!only || only === 'bare') await measure('bare handler + body read', 50000, async () => (await handler()).arrayBuffer());
if (!only || only === 'run') await measure('empty application.run', 20000, () => boot.application.run(env, async () => 1));
if (!only || only === 'invoke') await measure('persistence invoke (empty work)', 20000, () => boot.invoke(env, async () => 1));
if (!only || only === 'route') await measure('kernel route /api/ping', 20000, async () => { const r = await route(new Request('http://127.0.0.1/api/ping')); if (r.status !== 200) throw new Error(String(r.status)); await r.arrayBuffer(); });
await boot.application.stop({ reason: 'done' });
process.exit(0);
