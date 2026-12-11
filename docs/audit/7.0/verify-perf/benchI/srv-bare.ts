// Bare Bun.serve reference: same route, same JSON body as the Strata server.
import { SQL } from 'bun';
const sql = process.env.VP_PG ? new SQL(process.env.VP_PG, { max: Number(process.env.VP_PG_MAX ?? 10) }) : undefined;
const server = Bun.serve({
	port: 0,
	hostname: '127.0.0.1',
	routes: {
		'/api/ping': async () => {
			if (sql) { const [r] = await sql`SELECT 1 AS one`; return Response.json({ ok: true, at: r.one }); }
			return Response.json({ ok: true, at: 1 });
		},
	},
	fetch: () => new Response('nf', { status: 404 }),
});
console.error(`PORT=${server.port} BOOT_MS=0`);
