/**
 * The SQL that publishes a table under workspace row-level security. Pure string building, with
 * no database access, so the schema builder can use it without the role-management module.
 */
function assertSafeIdentifier(identifier: string): string {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
		throw new Error(`Invalid SQL identifier: ${identifier}`);
	}

	return identifier;
}

function enableWorkspaceRlsSql(tableName: string): string {
	const table = assertSafeIdentifier(tableName);

	const relation = /^[a-z][a-z0-9_]*$/.test(table) ? table : `"${table}"`;

	// A call, not `(SELECT app_current_workspace_id())`: the subquery makes a read by id slower, and
	// through the key on (workspace_id, id) a whole workspace takes one call either way.
	return `
ALTER TABLE ${relation} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${relation} FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS workspace_isolation ON ${relation};
CREATE POLICY workspace_isolation ON ${relation}
USING (workspace_id = app_current_workspace_id())
WITH CHECK (workspace_id = app_current_workspace_id());
`;
}

export { assertSafeIdentifier, enableWorkspaceRlsSql };
