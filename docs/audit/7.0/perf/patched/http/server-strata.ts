// Full Strata app server (compiled packages from the audit worktree) for HTTP benchmarks.
// Env: BENCH_ROUTES (default 10), BENCH_MODE=module|wrapApi, BENCH_AUTH=0|1,
//      BENCH_TENANCY=none|column, BENCH_EXTRA_MW (extra no-op middleware per route)
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { buildApplicationRoutes, defineApp } from '@getstrata/bootstrap/application';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { withMiddleware } from '@getstrata/core/http/routeMiddleware';

if (process.env.BENCH_SILENT === '1') { const log = console.log; console.log = (...a: unknown[]) => { if (typeof a[0] === 'string' && a[0].startsWith('PORT=')) log(...a); }; }
const routesCount = Number(process.env.BENCH_ROUTES ?? 10);
const mode = process.env.BENCH_MODE ?? 'module';
const withAuth = process.env.BENCH_AUTH === '1';
const tenancy = (process.env.BENCH_TENANCY ?? 'none') as 'none' | 'column';
const extraMiddleware = Number(process.env.BENCH_EXTRA_MW ?? 0);

const root = mkdtempSync(join(import.meta.dir, 'app-'));
Object.assign(process.env, {
	APP_ENV: 'production' === process.env.BENCH_ENV ? 'production' : 'development',
	CACHE_DRIVER: 'array',
	QUEUE_DRIVER: 'sync',
	SESSION_SECRET: 'bench-application-secret-of-sufficient-length',
	SIGNED_URL_SECRET: 'bench-application-signed-secret-of-sufficient-length',
	APP_URL: 'http://127.0.0.1',
	RATE_LIMIT_PER_MINUTE: process.env.BENCH_RATE ?? '1000000000',
	LOG_LEVEL: process.env.LOG_LEVEL ?? 'error',
});
if (!process.env.BENCH_REDIS_URL) delete process.env.REDIS_URL; else process.env.REDIS_URL = process.env.BENCH_REDIS_URL;
delete process.env.DATABASE_URL;
delete process.env.APP_DATABASE_URL;
delete process.env.MIGRATION_DATABASE_URL;

const noop = async (_request: Request, next: () => Promise<Response>) => next();
const payload = { ok: true, at: 1 };
const handler = async (_r: Request, ports?: any) => { if (process.env.BENCH_SLEEP) await Bun.sleep(Number(process.env.BENCH_SLEEP)); if (process.env.BENCH_QUERY) await ports.database.execute({ text: 'SELECT 1 AS one', params: [] }); return Response.json(payload); };
const extra = Array.from({ length: extraMiddleware }, () => noop);

const app = defineApp({
	root,
	database: () => process.env.BENCH_PG ? ({ driver: 'pgsql', url: process.env.BENCH_PG, max: Number(process.env.BENCH_PG_MAX ?? 10) }) : ({ driver: 'sqlite', filename: join(root, 'database.sqlite') }),
	models: [],
	repositories: [],
	migrate: async () => {},
	outbox: { listeners: [] },
	tenancy,
	frontend: 'api',
	defaults: { DATABASE_URL: 'sqlite:database.sqlite' },
	routes: (dependencies, modules, options) =>
		buildApplicationRoutes(
			dependencies,
			[
				...modules,
				{
					name: 'bench',
					routes: ({ kernel }) => {
						const make = () => {
							const h = extra.length ? withMiddleware(...extra)(handler) : handler;
							return mode === 'wrapApi' ? { GET: kernel.wrapApi(h) } : { GET: h };
						};
						const map: Record<string, unknown> = { '/api/ping': make(), '/api/heap': { GET: async () => { Bun.gc(true); const m = process.memoryUsage(); return Response.json({ heapUsedMB: +(m.heapUsed / 1048576).toFixed(1), rssMB: +(m.rss / 1048576).toFixed(1) }); } } };
						for (let i = 0; i < routesCount; i++) map[`/api/r${i}/:id`] = make();
						return map as never;
					},
				},
			],
			options,
		),
	auth: {
		token: createServiceToken('bench.auth'),
		create: () => ({
			metadata: () => ({
				authenticate: async (request: Request) => {
					if (!withAuth) return { status: 'absent', user: null, credentialSource: null } as const;
					const header = request.headers.get('authorization');
					if (header !== 'Bearer token-1') return { status: 'absent', user: null, credentialSource: null } as const;
					return {
						status: 'authenticated',
						user: { id: 1, name: 'Bench', email: 'b@example.com', role: 'member', abilities: ['notes:read'] },
						credentialSource: 'bearer',
					} as const;
				},
				memberships: async () => [],
				userTenantId: async () => 1,
				tenant: async (id: number) => ({ id, slug: `t${id}` }),
			}),
			config: {
				signatureSecret: 'bench-secret',
				sessionCookie: { cookieName: 'bench_session', production: false },
				passwordConfirmation: { secret: 'bench-secret', cookieName: 'bench_confirm', ttlSeconds: 60 },
			},
		}),
	},
} as never);

if (process.env.BENCH_EXIT_AFTER) setTimeout(() => process.exit(0), Number(process.env.BENCH_EXIT_AFTER) * 1000);
const started = performance.now();
const server = await (app as { createAppServer: (o: unknown) => Promise<{ server?: { port: number }; [k: string]: unknown }> }).createAppServer({
	migrate: false,
	server: { port: 0, native: { hostname: '127.0.0.1' } },
});
const bootMs = performance.now() - started;
const s = server as unknown as { server: { port: number } };
console.log(`PORT=${s.server.port} BOOT_MS=${bootMs.toFixed(1)} RSS_MB=${(process.memoryUsage().rss / 1048576).toFixed(1)}`);
