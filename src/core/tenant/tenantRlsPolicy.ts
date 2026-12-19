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

function tenantIsolationPolicy(table: string, predicate: string): string {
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
`;
}

function enableTenantRlsSql(tableName: string): string {
	const table = assertSafeIdentifier(tableName);

	return tenantIsolationPolicy(table, `tenant_id = app_current_tenant_id()`);
}

export { assertSafeIdentifier, enableTenantRlsSql, tenantIsolationPolicy };
