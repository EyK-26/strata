// DBR-04 variant: a leaked session-level app.bypass_identifier widens a later *tenant-scoped* read of users,
// because the tenant scope resets tenant_id and bypass_rls but not bypass_identifier.
import { generatedRlsBootstrapSql } from '/home/user/strata/src/core/tenant/enableTenantRls';
import { createPersistenceInvocation } from '/home/user/strata/src/bootstrap/persistenceInvocation';
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { createApplication } from '/home/user/strata/src/core/runtime/application';
const admin = new Bun.SQL({ url: 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime', max: 1 });
await admin.unsafe(`DROP TABLE IF EXISTS users; CREATE TABLE users (id serial primary key, tenant_id int not null, email text not null);
INSERT INTO users (tenant_id, email) VALUES (1, 'a@t1'), (2, 'b@t2');`);
await admin.unsafe(generatedRlsBootstrapSql(['users']));
await admin.unsafe(`GRANT SELECT ON users TO strata_app`);
const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'main', connections: { main: { driver: 'pgsql', url: 'postgresql://strata_app:dev-strata-app-change-me@localhost:5432/audit_verify_db_runtime', max: 1 } } }) });
await app.start();
const invoke = createPersistenceInvocation(app, 'main');
const emails = async (s: any) => JSON.stringify((await s.execute({ text: 'SELECT email FROM users ORDER BY id', params: [] })).map((r: any) => r.email));
const env = { kind: 'request' as const, tenant: { id: 1 } };
console.log('tenant 1 scope before:', await invoke(env, ({ database, policy }) => policy.run(database, { kind: 'tenant', tenantId: 1 }, emails)));
await invoke(env, ({ database }) => database.execute({ text: "SELECT set_config('app.bypass_identifier', 'b@t2', false)", params: [] }));
console.log('tenant 1 scope after one session-level set_config in an earlier execution:', await invoke(env, ({ database, policy }) => policy.run(database, { kind: 'tenant', tenantId: 1 }, emails)));
await app.stop();
await admin.unsafe('DROP TABLE users'); await admin.close();
