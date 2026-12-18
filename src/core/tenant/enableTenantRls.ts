function assertSafeIdentifier(identifier: string): string {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
		throw new Error(`Invalid SQL identifier: ${identifier}`);
	}

	return identifier;
}

const RLS_HELPER_SQL = `
CREATE OR REPLACE FUNCTION app_bypass_identifier()
RETURNS TEXT AS $$
BEGIN
  RETURN NULLIF(current_setting('app.bypass_identifier', true), '');
EXCEPTION
  WHEN others THEN
    RETURN NULL;
END;
$$ LANGUAGE plpgsql STABLE;

CREATE OR REPLACE FUNCTION app_current_tenant_id()
RETURNS INTEGER AS $$
BEGIN
  RETURN NULLIF(current_setting('app.tenant_id', true), '')::INTEGER;
EXCEPTION
  WHEN others THEN
    RETURN NULL;
END;
$$ LANGUAGE plpgsql STABLE;
`;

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

/** Accounts are found by id or by `email_lookup`, the email column's normalized or keyed form. */
function enableUsersRlsSql(): string {
	return tenantIsolationPolicy(
		'users',
		`tenant_id = app_current_tenant_id()
  OR (
    app_bypass_identifier() IS NOT NULL
    AND (
      id::text = app_bypass_identifier()
      OR email_lookup = app_bypass_identifier()
    )
  )`,
	);
}

function userOwnedIdentifierPredicate(
	table: string,
	userIdColumn: string,
	identifier: string,
): string {
	const userIdMatch = `${table}.${userIdColumn}::text = ${identifier}`;

	if (table === 'sessions') {
		return `(${table}.id::text = ${identifier} OR ${userIdMatch})`;
	}

	if (table === 'api_tokens' || table === 'auth_one_time_tokens') {
		return `(${table}.token_hash = ${identifier} OR ${userIdMatch})`;
	}

	return userIdMatch;
}

function enableUserOwnedRlsSql(
	tableName: string,
	userIdColumn = 'user_id',
	ownerTenantColumn?: string,
): string {
	const table = assertSafeIdentifier(tableName);

	const column = assertSafeIdentifier(userIdColumn);

	if (ownerTenantColumn !== undefined) {
		// The caller must enforce (owner tenant, user ID) with a foreign key to users.
		const tenant = assertSafeIdentifier(ownerTenantColumn);

		return tenantIsolationPolicy(
			table,
			`${tenant} = (SELECT app_current_tenant_id()) OR ${userOwnedIdentifierPredicate(table, column, '(SELECT app_bypass_identifier())')}`,
		);
	}

	// Keep point lookups independent of tenant size and avoid shadowing the outer table.
	const owner = table.toLowerCase() === 'u' ? 'owner_user' : 'u';

	return tenantIsolationPolicy(
		table,
		`EXISTS (
    SELECT 1 FROM users ${owner}
    WHERE ${owner}.id = ${table}.${column} AND ${owner}.tenant_id = app_current_tenant_id()
  )
  OR ((SELECT app_bypass_identifier()) IS NOT NULL AND ${userOwnedIdentifierPredicate(table, column, 'app_bypass_identifier()')})`,
	);
}

function generatedRlsBootstrapSql(
	tables: readonly string[],
	userOwnedTables: readonly string[] = [],
): string {
	return [
		RLS_HELPER_SQL,
		...tables.map((table) => (table === 'users' ? enableUsersRlsSql() : enableTenantRlsSql(table))),
		...userOwnedTables.map((table) => enableUserOwnedRlsSql(table)),
	].join('\n');
}

export {
	type LivePostgresRole,
	type PostgresRuntimeGrants,
	type PostgresRuntimePrivilege,
	type PostgresRuntimeTableGrant,
	assertPostgresRoleCannotBypassRls,
	dropPostgresTablesAsAdmin,
	ensurePostgresAppRole,
	ensurePostgresDatabaseAndAppRole,
	grantPostgresAppRolePrivileges,
	inspectCurrentPostgresRole,
	isPostgresUrl,
	openPostgresAdminConnection,
	POSTGRES_RUNTIME_ROLE_SQL,
	POSTGRES_APP_ROLE,
	POSTGRES_APP_ROLE_PASSWORD,
	POSTGRES_IDENTIFIER_MAX_BYTES,
	POSTGRES_SUPERUSER_PASSWORD,
	postgresAppRoleSql,
	postgresDatabaseNameFromUrl,
	postgresRoleWarnings,
	postgresUrlUsername,
	quoteSqlIdentifier,
	quoteSqlLiteral,
} from './postgresAppRole';
export { enableTenantRlsSql, enableUserOwnedRlsSql, generatedRlsBootstrapSql, RLS_HELPER_SQL };
export {
	assertSupportedPostgresVersion,
	POSTGRES_SERVER_VERSION_SQL,
	type PostgresServerVersionRow,
	SUPPORTED_POSTGRES_MAJORS,
} from '../database/postgresVersion';
