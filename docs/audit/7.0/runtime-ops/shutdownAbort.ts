// Proof: one client that disconnects while its request drains during shutdown makes the
// HTTP drain hook throw; the application then skips every flush and close hook (tracing
// flush, cache/DB close) and stop() reports failure, so the process exits 1.
import { createApplication } from '/home/user/strata/src/core/runtime/application.ts';
import { webServerResource } from '/home/user/strata/src/bootstrap/web/server.ts';

const events: string[] = [];
let server: import('bun').Server<unknown> | undefined;
const app = createApplication({
	providers: [{
		name: 'telemetry',
		async setup(scope) {
			await scope.acquire({ name: 'tracing', open: () => ({ ok: true as const, value: 1 }),
				flush: () => { events.push('tracing.flush'); }, close: () => { events.push('tracing.close'); } });
			await scope.acquire({ name: 'db.pool', open: () => ({ ok: true as const, value: 1 }), close: () => { events.push('db.close'); } });
		},
	}],
	transports: [{
		name: 'http',
		async setup(scope) {
			server = await scope.acquire(webServerResource({ port: 0, env: { APP_ENV: 'local' }, routes: {
				'/slow': async () => { await Bun.sleep(300); return new Response('done'); },
			} }));
		},
	}],
});
await app.start();
const client = new AbortController();
const inflight = fetch(`${server!.url.origin}/slow`, { signal: client.signal }).catch((e) => `client: ${e.name}`);
await Bun.sleep(50);
const stopping = app.stop({ reason: 'SIGTERM' });
await Bun.sleep(20);
client.abort(); // e.g. a load balancer closes the connection during the deploy
console.log(await inflight);
const result = await stopping;
console.log('stop successful:', result.successful, 'timedOut:', result.timedOut);
console.log('cleanup hooks that ran:', events.length ? events : '(none)');
console.log('errors:', result.snapshot.errors.map((e) => `${e.code}: ${(e.error as Error)?.message}`));
