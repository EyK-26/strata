// Heap over many HTTP requests through webServerResource + application.run per request.
import { createApplication } from '/home/user/strata/src/core/runtime/application.ts';
import { webServerResource } from '/home/user/strata/src/bootstrap/web/server.ts';
let server: import('bun').Server<unknown> | undefined;
const app = createApplication({ providers: [], transports: [{ name: 'http', async setup(scope) {
	server = await scope.acquire(webServerResource({ port: 0, env: { APP_ENV: 'local' }, routes: { '/x': async (req: Request) => {
		return app.run({ kind: 'request', actor: { kind: 'system', policy: 'audit' } }, async (s) => { await s.acquire({ name: 'pin', open: () => ({ ok: true as const, value: 1 }), close: () => undefined }); return new Response('ok'); });
	} } }));
} }] });
await app.start();
const url = `${server!.url.origin}/x`;
for (let round = 1; round <= 5; round++) {
	const t = performance.now();
	for (let i = 0; i < 40; i++) await Promise.all(Array.from({ length: 100 }, () => fetch(url).then((r) => r.text())));
	Bun.gc(true);
	console.log(`requests=${round * 4000} heapMB=${(process.memoryUsage().heapUsed / 1e6).toFixed(1)} rssMB=${(process.memoryUsage().rss / 1e6).toFixed(0)} roundMs=${(performance.now() - t).toFixed(0)}`);
}
console.log('stop', (await app.stop()).successful);
