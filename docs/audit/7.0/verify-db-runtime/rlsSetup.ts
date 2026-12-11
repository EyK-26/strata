import { generatedRlsBootstrapSql } from '/home/user/strata/src/core/tenant/enableTenantRls';
const admin = new Bun.SQL('postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime');
await admin.unsafe(`DROP TABLE IF EXISTS notes; CREATE TABLE notes (id serial primary key, tenant_id int not null, body text);
CREATE INDEX notes_tenant ON notes(tenant_id);`);
await admin.unsafe(generatedRlsBootstrapSql(['notes']));
await admin.unsafe(`GRANT USAGE ON SCHEMA public TO strata_app; GRANT SELECT, INSERT, UPDATE, DELETE ON notes TO strata_app; GRANT USAGE ON SEQUENCE notes_id_seq TO strata_app;`);
await admin.unsafe(`INSERT INTO notes (tenant_id, body) SELECT (g % 2) + 1, 'n' || g FROM generate_series(1, 10) g`);
console.log(await admin.unsafe(`SELECT tenant_id, count(*)::int FROM notes GROUP BY 1 ORDER BY 1`));
await admin.close();
