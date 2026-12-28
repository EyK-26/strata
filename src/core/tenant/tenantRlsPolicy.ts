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

function enableTenantRlsSql(tableName: string): string {
	const table = assertSafeIdentifier(tableName);

	const relation = /^[a-z][a-z0-9_]*$/.test(table) ? table : `"${table}"`;

	// A call, not `(SELECT app_current_tenant_id())`: the subquery makes a read by id slower, and
	// through the key on (tenant_id, id) a whole workspace takes one call either way.
	return `
ALTER TABLE ${relation} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${relation} FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ${relation};
CREATE POLICY tenant_isolation ON ${relation}
USING (tenant_id = app_current_tenant_id())
WITH CHECK (tenant_id = app_current_tenant_id());
`;
}

export { assertSafeIdentifier, enableTenantRlsSql };
