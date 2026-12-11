// Sequential kernel-route loop for CPU profiling (conc=1) or with C concurrent loops.
import { fixture, buildApplicationRoutes } from './fixture';
console.log = () => {};
const handler = async () => Response.json({ ok: true, at: 1 });
const app = fixture({ routes: (d: any, m: any, o: any) => buildApplicationRoutes(d, [...m, { name: 'bench', routes: () => ({ '/api/ping': { GET: handler } }) }], o) });
const boot = await app.bootstrapApp({ migrate: false });
const route = boot.routes['/api/ping'].GET as (r: Request) => Promise<Response>;
const N = Number(process.argv[2] ?? 30000); const C = Number(process.argv[3] ?? 1);
const one = async () => { const r = await route(new Request('http://127.0.0.1/api/ping')); await r.arrayBuffer(); };
for (let i = 0; i < 3000; i++) await one();
const t = performance.now();
await Promise.all(Array.from({ length: C }, async () => { for (let i = 0; i < N / C; i++) await one(); }));
process.stderr.write(`N=${N} C=${C} us/req=${(((performance.now() - t) * 1000) / N).toFixed(1)}\n`);
await boot.application.stop({ reason: 'done' });
process.exit(0);
