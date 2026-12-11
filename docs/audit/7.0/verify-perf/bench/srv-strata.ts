// Strata API server (compiled packages) with /api/ping returning the same JSON as srv-bare.
// Env: VP_ROUTES (extra parameter routes, default 10), VP_PG (Postgres URL: one SELECT 1 per request).
import { fixture, buildApplicationRoutes } from './fixture';
const routes = Number(process.env.VP_ROUTES ?? 10);
const handler = async (_r: Request, ports?: any) => {
	if (process.env.VP_PG) { const [r] = await ports.database.execute({ text: 'SELECT 1 AS one', params: [] }); return Response.json({ ok: true, at: r?.one ?? 1 }); }
	return Response.json({ ok: true, at: 1 });
};
const app = fixture({
	...(process.env.VP_PG ? { database: () => ({ driver: 'pgsql', url: process.env.VP_PG, max: Number(process.env.VP_PG_MAX ?? 10) }) } : {}),
	routes: (deps: any, modules: any, options: any) =>
		buildApplicationRoutes(deps, [...modules, { name: 'bench', routes: () => {
			const map: Record<string, unknown> = { '/api/ping': { GET: handler } };
			for (let i = 0; i < routes; i++) map[`/api/r${i}/:id`] = { GET: handler };
			return map;
		} }], options),
});
const t0 = performance.now();
const server = await app.createAppServer({ migrate: false, server: { port: 0, native: { hostname: '127.0.0.1' } } });
console.error(`PORT=${server.server.port} BOOT_MS=${(performance.now() - t0).toFixed(1)} RSS_MB=${(process.memoryUsage().rss / 1048576).toFixed(1)}`);
