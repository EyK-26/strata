// DBR-02: does the generated RLS policy prevent index use? Small scale: 300k rows, 300 tenants.
import { generatedRlsBootstrapSql } from '/home/user/strata/src/core/tenant/enableTenantRls';
const admin = new Bun.SQL({ url: 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime', max: 1 });
await admin.unsafe(`DROP TABLE IF EXISTS big; CREATE TABLE big (id serial primary key, tenant_id int not null, body text);
INSERT INTO big (tenant_id, body) SELECT (g % 300) + 1, 'n' || g FROM generate_series(1, 300000) g;
CREATE INDEX big_tenant ON big(tenant_id); ANALYZE big;`);
await admin.unsafe(generatedRlsBootstrapSql(['big']));
await admin.unsafe(`GRANT USAGE ON SCHEMA public TO strata_app; GRANT SELECT ON big TO strata_app;`);
const app = new Bun.SQL({ url: 'postgresql://strata_app:dev-strata-app-change-me@localhost:5432/audit_verify_db_runtime', max: 1 });
async function plan(label: string, q: string) {
	const rows = await app.begin(async (tx) => {
		await tx.unsafe(`SELECT set_config('app.tenant_id', '7', true)`);
		return tx.unsafe(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${q}`);
	});
	const lines = rows.map((r: any) => r['QUERY PLAN']);
	console.log(`${label}:\n   ${lines.filter((l: string) => /Scan|Filter|Rows Removed|Execution Time|Index Cond/.test(l)).map((l: string) => l.trim()).join('\n   ')}`);
}
await plan('A generated policy, RLS only', 'SELECT count(*) FROM big');
await plan('B generated policy + explicit WHERE tenant_id = 7', 'SELECT count(*) FROM big WHERE tenant_id = 7');
// C: same plpgsql helpers, policy without the OR
await admin.unsafe(`DROP POLICY tenant_isolation ON big; CREATE POLICY tenant_isolation ON big USING (tenant_id = app_current_tenant_id())`);
await plan('C plpgsql helper, policy without OR, RLS only', 'SELECT count(*) FROM big');
// D: inlinable SQL helper, policy with OR
await admin.unsafe(`CREATE OR REPLACE FUNCTION v_bypass() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT COALESCE(current_setting('app.bypass_rls', true), 'false') = 'true' $$;
CREATE OR REPLACE FUNCTION v_tenant() RETURNS integer LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::integer $$;
GRANT EXECUTE ON FUNCTION v_bypass(), v_tenant() TO strata_app;
DROP POLICY tenant_isolation ON big; CREATE POLICY tenant_isolation ON big USING (v_bypass() OR tenant_id = v_tenant())`);
await plan('D inlinable sql helpers, same OR, RLS only', 'SELECT count(*) FROM big');
await admin.unsafe(`DROP TABLE big; DROP FUNCTION v_bypass(); DROP FUNCTION v_tenant();`);
await app.close(); await admin.close();
