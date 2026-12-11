const server = Bun.serve({
	port: 0,
	hostname: '127.0.0.1',
	routes: {
		'/api/ping': () => Response.json({ ok: true, at: 1 }),
	},
	fetch: () => new Response('nf', { status: 404 }),
});
console.log(`PORT=${server.port}`);
