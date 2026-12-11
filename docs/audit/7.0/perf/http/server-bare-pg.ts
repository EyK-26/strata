import { SQL } from 'bun';
const sql = new SQL(process.env.BENCH_PG!, { max: 10 });
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', routes: { '/api/ping': async () => { const [r] = await sql`SELECT 1 AS one`; return Response.json({ ok: true, at: r.one }); } } });
console.log(`PORT=${server.port}`);
