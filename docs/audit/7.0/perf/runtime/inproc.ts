// In-process cost per request (no sockets): bare handler, kernel route, empty invoke, middleware layers.
import { buildApplicationRoutes } from '@getstrata/bootstrap/application';
import { withMiddleware } from '@getstrata/core/http/routeMiddleware';
import { benchDefinition, defineApp } from './appFixture';

const realLog = console.log;
console.log = () => {};
const handler = async () => Response.json({ ok: true, at: 1 });
const app = defineApp(
	benchDefinition({
		routes: (deps: any, modules: any, options: any) =>
			buildApplicationRoutes(deps, [...modules, { name: 'bench', routes: () => ({ '/api/ping': { GET: handler } }) }], options),
	}),
);
const boot = await (app as any).bootstrapApp({ migrate: false });
const route = boot.routes['/api/ping'].GET as (r: Request) => Promise<Response>;
const envelope = { kind: 'request', actor: { kind: 'system', policy: 'bench' } } as const;

async function measure(label: string, n: number, fn: () => Promise<unknown>) {
	for (let i = 0; i < Math.min(2000, n); i++) await fn();
	const runs: number[] = [];
	for (let r = 0; r < 5; r++) {
		Bun.gc(true);
		const t0 = performance.now();
		for (let i = 0; i < n; i++) await fn();
		runs.push(((performance.now() - t0) * 1000) / n);
	}
	runs.sort((a, b) => a - b);
	realLog(`${label.padEnd(44)} median=${runs[2]!.toFixed(2)}us  [${runs[0]!.toFixed(2)}..${runs[4]!.toFixed(2)}]`);
	return runs[2]!;
}

const req = () => new Request('http://127.0.0.1/api/ping');
await measure('bare handler + body read', 50000, async () => (await handler()).arrayBuffer());
await measure('empty application.run (invoke)', 20000, () => boot.invoke(envelope, async () => 1));
await measure('kernel route /api/ping (full stack)', 20000, async () => {
	const r = await route(req());
	if (r.status !== 200) throw new Error(String(r.status));
	await r.arrayBuffer();
});
const noop = async (_r: Request, next: () => Promise<Response>) => next();
const l0 = await measure('withMiddleware x0', 50000, async () => (await withMiddleware()(handler)(req())).arrayBuffer());
const l10 = await measure('withMiddleware x10 noop', 50000, async () => (await withMiddleware(...Array(10).fill(noop))(handler)(req())).arrayBuffer());
const l50 = await measure('withMiddleware x50 noop', 20000, async () => (await withMiddleware(...Array(50).fill(noop))(handler)(req())).arrayBuffer());
realLog(`per noop layer ~ ${((l50 - l0) / 50).toFixed(2)}us (x10: ${((l10 - l0) / 10).toFixed(2)}us)`);
await boot.application.stop({ reason: 'done' });
process.exit(0);
