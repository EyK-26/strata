/**
 * The SQL that publishes a table under tenant row-level security. Pure string building, with
 * no database access, so the schema builder can use it without the role-management module.
 */
function assertSafeIdentifier(identifier: string): string {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
		throw new Error(`Invalid SQL identifier: ${identifier}`);
	}

	return identifier;
}

function tenantIsolationPolicy(table: string, predicate: string, tenantColumn?: string): string {
	return `
ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ${table};
CREATE POLICY tenant_isolation ON ${table}
USING (
  ${predicate}
)
WITH CHECK (
  ${predicate}
);
${tenantColumn === undefined ? '' : `COMMENT ON POLICY tenant_isolation ON ${table} IS 'strata:tenant-column=${tenantColumn}';\n`}`;
}

function enableTenantRlsSql(tableName: string, tenantColumn = 'tenant_id'): string {
	const table = assertSafeIdentifier(tableName);

	const column = assertSafeIdentifier(tenantColumn);

	const relation = /^[a-z][a-z0-9_]*$/.test(table) ? table : `"${table}"`;

	const identifier = column === 'tenant_id' ? column : `"${column}"`;

	return tenantIsolationPolicy(relation, `${identifier} = app_current_tenant_id()`, column);
}

export { assertSafeIdentifier, enableTenantRlsSql, tenantIsolationPolicy };
