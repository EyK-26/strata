import { enableWorkspaceRlsSql } from './workspaceRlsPolicy.ts';

/**
 * A policy asks these once for each row that a plan reads. So they have no EXCEPTION block, which
 * doubles that cost. They are not LANGUAGE sql, and policies do not wrap them in `(SELECT ...)`: the
 * planner would then walk the accounts of every workspace by id to find a few of a middle-sized one.
 */
const RLS_HELPER_SQL = `
CREATE OR REPLACE FUNCTION app_account_identifier()
RETURNS TEXT AS $$
BEGIN
  RETURN NULLIF(current_setting('app.account_identifier', true), '');
END;
$$ LANGUAGE plpgsql STABLE;

CREATE OR REPLACE FUNCTION app_current_workspace_id()
RETURNS INTEGER AS $$
BEGIN
  RETURN CASE WHEN pg_input_is_valid(current_setting('app.workspace_id', true), 'integer')
    THEN current_setting('app.workspace_id', true)::INTEGER END;
END;
$$ LANGUAGE plpgsql STABLE;
`;

export {
	type LivePostgresRole,
	type PostgresRuntimeGrants,
	type PostgresRuntimePrivilege,
	type PostgresRuntimeTableGrant,
	assertPostgresApplicationDatabase,
	assertPostgresRoleCannotBypassRls,
	ensurePostgresDatabaseAndAppRole,
	grantPostgresAppRolePrivileges,
	isPostgresUrl,
	openPostgresAdminConnection,
	POSTGRES_RUNTIME_ROLE_SQL,
	POSTGRES_APP_ROLE,
	POSTGRES_APP_ROLE_PASSWORD,
	POSTGRES_IDENTIFIER_MAX_BYTES,
	POSTGRES_SUPERUSER_PASSWORD,
	POSTGRES_SYSTEM_DATABASES,
	postgresDatabaseNameFromUrl,
	postgresRoleWarnings,
	postgresWorkspaceSchemaProblemsSql,
	postgresUrlPassword,
	postgresUrlUsername,
	quoteSqlIdentifier,
	quoteSqlLiteral,
	resolvePostgresAdminUrl,
	POSTGRES_ADMINISTRATIVE_ROLE_SQL,
} from './postgresAppRole';
export { enableWorkspaceRlsSql, RLS_HELPER_SQL };
export {
	assertSupportedPostgresVersion,
	MINIMUM_POSTGRES_MAJOR,
	POSTGRES_SERVER_VERSION_SQL,
	type PostgresServerVersionRow,
} from '../database/postgresVersion';
