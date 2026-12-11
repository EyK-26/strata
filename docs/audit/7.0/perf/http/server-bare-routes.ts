const n = Number(process.env.BENCH_ROUTES ?? 10);
const routes: Record<string, () => Response> = { '/api/ping': () => Response.json({ ok: true, at: 1 }) };
for (let i = 0; i < n; i++) routes[`/api/r${i}/:id`] = () => Response.json({ ok: true, at: 1 });
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', routes, fetch: () => new Response('nf', { status: 404 }) });
console.log(`PORT=${server.port}`);
