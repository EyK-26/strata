// Count journal/engine calls per kernel request (runs from my worktree source via path aliases).
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { buildApplicationRoutes, defineApp } from '@getstrata/bootstrap/application';
import { createServiceToken } from '@getstrata/core/contracts/token';
import * as tokenMod from '@getstrata/core/contracts/token';
import { ResourceJournal } from '@getstrata/core/runtime/resourceJournal';
import { ServiceContainer } from '@getstrata/core/contracts/container';
const counts: Record<string, number> = {};
const bump = (k: string, n = 1) => { counts[k] = (counts[k] ?? 0) + n; };
const P = ResourceJournal.prototype as any;
for (const m of ['registerDynamicGroup', 'finalizeGroups', 'acquire', 'blockedGroups', 'reverseResources', 'pruneGroups', 'view', 'hook']) {
	const orig = P[m]; if (!orig) continue;
	P[m] = function (...a: any[]) { bump(m); if (m === 'blockedGroups' || m === 'reverseResources') bump(m + '.resourcesVisited', this.resources.size); if (m === 'registerDynamicGroup') bump('requiresPerGroup', a[1].length); return orig.apply(this, a); };
}
const C = ServiceContainer.prototype as any;
for (const m of ['resolve', 'set', 'get', 'has']) { const o = C[m]; if (o) C[m] = function (...a: any[]) { bump('container.' + m); return o.apply(this, a); }; }
const freeze = Object.freeze; (Object as any).freeze = (o: any) => { bump('Object.freeze'); return freeze(o); };
const root = mkdtempSync(join(import.meta.dir, 'app-'));
Object.assign(process.env, { APP_ENV: 'development', CACHE_DRIVER: 'array', QUEUE_DRIVER: 'sync', SESSION_SECRET: 'verify-perf-application-secret-of-sufficient-length', SIGNED_URL_SECRET: 'verify-perf-application-signed-secret-of-sufficient-length', APP_URL: 'http://127.0.0.1', RATE_LIMIT_PER_MINUTE: '1000000000' });
for (const k of ['REDIS_URL', 'DATABASE_URL', 'APP_DATABASE_URL', 'MIGRATION_DATABASE_URL']) delete process.env[k];
console.log = () => {};
const handler = async () => Response.json({ ok: true, at: 1 });
const app: any = defineApp({ root, database: () => ({ driver: 'sqlite', filename: join(root, 'db.sqlite') }), models: [], repositories: [], migrate: async () => {}, outbox: { listeners: [] }, tenancy: 'none', frontend: 'api', defaults: { DATABASE_URL: 'sqlite:database.sqlite' },
	routes: (d: any, m: any, o: any) => buildApplicationRoutes(d, [...m, { name: 'bench', routes: () => ({ '/api/ping': { GET: handler } }) }], o),
	auth: { token: createServiceToken('verify.auth'), create: () => ({ metadata: () => ({ authenticate: async () => ({ status: 'absent', user: null, credentialSource: null }), memberships: async () => [], userTenantId: async () => 1, tenant: async (id: number) => ({ id, slug: 't' }) }), config: { signatureSecret: 's', sessionCookie: { cookieName: 'vs', production: false }, passwordConfirmation: { secret: 's', cookieName: 'vc', ttlSeconds: 60 } } }) } } as never);
const boot = await app.bootstrapApp({ migrate: false });
const route = boot.routes['/api/ping'].GET;
for (let i = 0; i < 100; i++) await (await route(new Request('http://127.0.0.1/api/ping'))).arrayBuffer();
for (const k of Object.keys(counts)) delete counts[k];
const runOrig = boot.application.run.bind(boot.application); boot.application.run = (...a: any[]) => { bump('application.run'); return runOrig(...a); };
const N = 1000;
for (let i = 0; i < N; i++) await (await route(new Request('http://127.0.0.1/api/ping'))).arrayBuffer();
const journal = (boot.application as any).journal;
process.stderr.write(`static groups=${journal.staticKeys.length} live resources(after)=${journal.resources.size} definitions=${journal.definitions.size}\n`);
for (const [k, v] of Object.entries(counts).sort()) process.stderr.write(`${k.padEnd(36)} per request=${(v / N).toFixed(1)}\n`);
await boot.application.stop({ reason: 'done' });
process.exit(0);
