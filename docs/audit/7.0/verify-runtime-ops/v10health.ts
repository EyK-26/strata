// Proof: /ready and /health ping the database through the request pool with no deadline.
// When the pool is busy (here max=2, both connections in long transactions) the probe
// waits for a connection; a probe also opens a fresh Redis connection per call.
import { createApplication } from '/home/user/strata/src/core/runtime/application.ts';
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings.ts';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens.ts';
import { createHealthRoutes } from '/home/user/strata/src/bootstrap/health.ts';
import { ServiceContainer } from '/home/user/strata/src/core/contracts/container.ts';

const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'main', connections: { main: { driver: 'pgsql', url: 'postgresql://postgres:pw@localhost:5432/audit_verify_runtime_ops', max: 2 } } }) });
await app.start();
const invoke = (envelope: any, work: any) => app.run(envelope, (scope) => work({ database: scope.resolve(DATABASE_SESSION_TOKEN) }));
const routes = createHealthRoutes({ container: new ServiceContainer(), invoke } as any, { pingOnHealth: true });
let t = performance.now();
let r = await routes['/ready']();
console.log(`idle pool: /ready ${r.status} in ${(performance.now() - t).toFixed(0)}ms`);
const busy = Array.from({ length: 2 }, () => app.run({ kind: 'request', actor: { kind: 'system', policy: 'audit' } }, (s) => s.resolve(DATABASE_SESSION_TOKEN).transaction((tx) => tx.execute({ text: 'SELECT pg_sleep(3)', params: [] }))));
await Bun.sleep(200);
t = performance.now();
r = await routes['/ready']();
console.log(`busy pool (app healthy, just loaded): /ready ${r.status} in ${(performance.now() - t).toFixed(0)}ms (kubelet default probe timeout is 1000ms)`);
await Promise.all(busy);
await app.stop();
