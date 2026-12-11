// Per-request in-process kernel cost under an env variant (median of 5 x 10k requests).
import { buildApplicationRoutes } from '@getstrata/bootstrap/application';
import { benchDefinition, defineApp } from './appFixture';
const realLog = console.log;
console.log = () => {};
const handler = async () => Response.json({ ok: true, at: 1 });
const app = defineApp(benchDefinition({
	routes: (deps: any, modules: any, options: any) =>
		buildApplicationRoutes(deps, [...modules, { name: 'bench', routes: () => ({ '/api/ping': { GET: handler } }) }], options),
}));
const boot = await (app as any).bootstrapApp({ migrate: false });
const route = boot.routes['/api/ping'].GET as (r: Request) => Promise<Response>;
for (let i = 0; i < 3000; i++) await (await route(new Request('http://127.0.0.1/api/ping'))).arrayBuffer();
const xs: number[] = [];
for (let r = 0; r < 5; r++) {
	const t0 = performance.now();
	for (let i = 0; i < 10000; i++) await (await route(new Request('http://127.0.0.1/api/ping'))).arrayBuffer();
	xs.push((performance.now() - t0) * 100 / 1000);
}
xs.sort((a, b) => a - b);
const r = await route(new Request('http://127.0.0.1/api/ping'));
realLog(`${(process.argv[2] ?? 'default').padEnd(28)} median=${xs[2]!.toFixed(1)}us/request [${xs[0]!.toFixed(1)}..${xs[4]!.toFixed(1)}] traceparent=${r.headers.get('traceparent') ? 'yes' : 'no'}`);
process.exit(0);
