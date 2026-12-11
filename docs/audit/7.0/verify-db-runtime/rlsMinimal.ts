// DBR-14: how much of the RLS scope cost is avoidable? Compare policy.run with a minimal BEGIN + set_config + work + COMMIT.
import { createPersistenceInvocation } from '/home/user/strata/src/bootstrap/persistenceInvocation';
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { createApplication } from '/home/user/strata/src/core/runtime/application';
const url = 'postgresql://strata_app:dev-strata-app-change-me@localhost:5432/audit_verify_db_runtime';
const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'main', connections: { main: { driver: 'pgsql', url, max: 1 } } }) });
await app.start();
const invoke = createPersistenceInvocation(app, 'main');
const env = { kind: 'request' as const, tenant: { id: 1 } };
const q = { text: 'SELECT id FROM notes WHERE id = $1', params: [1] };
const N = 400;
const time = async (label: string, f: () => Promise<unknown>) => { for (let i = 0; i < 50; i++) await f(); const t0 = performance.now(); for (let i = 0; i < N; i++) await f(); console.log(label, ((performance.now() - t0) / N).toFixed(2) + 'ms'); };
await time('unscoped execute            ', () => invoke(env, ({ database }) => database.execute(q)));
await time('plain transaction (3 stmts) ', () => invoke(env, ({ database }) => database.transaction((tx) => tx.execute(q))));
await time('minimal RLS (4 stmts)       ', () => invoke(env, ({ database }) => database.transaction(async (tx) => { await tx.execute({ text: "SELECT set_config('app.tenant_id', $1, true), set_config('app.bypass_rls', 'false', true)", params: ['1'] }); return tx.execute(q); })));
await time('policy.run tenant (6 stmts) ', () => invoke(env, ({ database, policy }) => policy.run(database, { kind: 'tenant', tenantId: 1 }, (tx) => tx.execute(q))));
await app.stop();
