import { createBunSqlPool } from '../database/bunSql';
import { isProductionEnv } from '../runtime/appEnv';

/**
 * Application Postgres login role for FORCE RLS.
 *
 * Superuser (typically `postgres`) may CREATE ROLE, CREATE DATABASE, GRANT,
 * migrate, and migrate:fresh DROP TABLE. Tables are owned by the role that ran
 * CREATE TABLE, so the NOBYPASSRLS runtime role cannot drop them. Runtime
 * DATABASE_URL / APP_DATABASE_URL must be this NOBYPASSRLS role.
 * docker-entrypoint-initdb.d only runs on an empty volume; call
 * ensurePostgresDatabaseAndAppRole() during explicit provisioning/migration so
 * existing volumes get the role and table GRANTs after migrate:fresh. Production
 * runtime processes only connect through the already-provisioned restricted role.
 *
 * Admin DDL (table grants, CREATE TABLE, DROP TABLE) must run on the
 * application database. postgres/template1 are only for CREATE DATABASE.
 */

const POSTGRES_APP_ROLE = 'strata_app';

const POSTGRES_APP_ROLE_PASSWORD = 'dev-strata-app-change-me';

const POSTGRES_SUPERUSER_PASSWORD = 'dev-postgres-change-me';

const LEGACY_POSTGRES_SUPERUSER_PASSWORD = 'postgres';

type PostgresSql = {
	unsafe<T>(query: string, params?: readonly unknown[]): Promise<T[]>;
	close?: () => Promise<void> | void;
};

type ConnectPostgres = (url: string) => PostgresSql;

type LivePostgresRole = {
	rolname: string;
	rolsuper: boolean;
	rolbypassrls: boolean;
	owns_rls_tables: boolean;
	has_privileged_membership: boolean;
};

type PostgresAdminOptions = {
	runtimeUrl: string;
	migrationUrl?: string;
	superuserPassword?: string;
	connect?: ConnectPostgres;
};

function assertSafeSqlIdentifier(identifier: string, label: string): string {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
		throw new Error(`Refusing unsafe Postgres ${label}: ${identifier}`);
	}

	return identifier;
}

function quoteSqlLiteral(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function isPostgresUrl(raw: string | undefined): boolean {
	const trimmed = raw?.trim() ?? '';

	if (!trimmed) {
		return false;
	}

	try {
		const url = new URL(trimmed);

		return url.protocol === 'postgres:' || url.protocol === 'postgresql:';
	} catch {
		return false;
	}
}

function postgresUrlUsername(raw: string): string | null {
	if (!isPostgresUrl(raw)) {
		return null;
	}

	return decodeURIComponent(new URL(raw).username);
}

function postgresDatabaseNameFromUrl(raw: string): string {
	let name = '';

	try {
		name = decodeURIComponent(new URL(raw).pathname.replace(/^\//, ''));
	} catch {
		throw new Error(`DATABASE_URL is not a valid URL: ${raw}`);
	}

	if (!name) {
		throw new Error('DATABASE_URL is missing a database name.');
	}

	return assertSafeSqlIdentifier(name, 'database name');
}

function withPostgresUrlCredentials(raw: string, username: string, password: string): string {
	const url = new URL(raw);

	url.username = username;
	url.password = password;

	return url.toString();
}

function withPostgresDatabaseName(raw: string, database: string): string | null {
	try {
		const url = new URL(raw);

		if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
			return null;
		}

		url.pathname = `/${database}`;

		return url.toString();
	} catch {
		return null;
	}
}

function uniqueUrls(urls: Array<string | null | undefined>): string[] {
	const seen = new Set<string>();

	const out: string[] = [];

	for (const url of urls) {
		const trimmed = url?.trim() ?? '';

		if (!trimmed || seen.has(trimmed)) {
			continue;
		}

		seen.add(trimmed);
		out.push(trimmed);
	}

	return out;
}

function postgresAdminUrls(options: {
	runtimeUrl: string;
	migrationUrl?: string;
	superuserPassword?: string;
}): string[] {
	const urls: string[] = [];

	const seen = new Set<string>();

	const push = (url: string | undefined) => {
		const trimmed = url?.trim() ?? '';

		if (!trimmed || seen.has(trimmed)) {
			return;
		}

		seen.add(trimmed);
		urls.push(trimmed);
	};

	push(options.migrationUrl);

	if (!isPostgresUrl(options.runtimeUrl)) {
		return urls;
	}

	// Production may use only explicitly configured administrative credentials.
	if (isProductionEnv() && !options.superuserPassword?.trim()) {
		return urls;
	}

	const superuserPassword = options.superuserPassword ?? POSTGRES_SUPERUSER_PASSWORD;

	push(withPostgresUrlCredentials(options.runtimeUrl, 'postgres', superuserPassword));

	// Last-resort password "postgres" is admin fallback only, and only when APP_ENV is local.
	// Not a runtime URL. with-host-env.sh must not point APP_DATABASE_URL here.
	if (!isProductionEnv()) {
		push(
			withPostgresUrlCredentials(
				options.runtimeUrl,
				'postgres',
				LEGACY_POSTGRES_SUPERUSER_PASSWORD,
			),
		);
	}

	return urls;
}

function resolveTargetDatabaseName(options: {
	runtimeUrl: string;
	migrationUrl?: string;
}): string | null {
	if (isPostgresUrl(options.runtimeUrl)) {
		return postgresDatabaseNameFromUrl(options.runtimeUrl);
	}

	const migrationUrl = options.migrationUrl?.trim() ?? '';

	if (isPostgresUrl(migrationUrl)) {
		return postgresDatabaseNameFromUrl(migrationUrl);
	}

	return null;
}

function defaultConnect(url: string): PostgresSql {
	return createBunSqlPool({ url, max: 1 });
}

async function closePostgres(sql: PostgresSql): Promise<void> {
	if (!sql.close) {
		return;
	}

	try {
		await sql.close();
	} catch {
		// ignore close failures after a failed ping or when the caller already closed
	}
}

async function verifyDatabase(sql: PostgresSql, candidate: string): Promise<void> {
	const [current] = await sql.unsafe<{ name: string }>('SELECT current_database() AS name');

	if (current?.name !== postgresDatabaseNameFromUrl(candidate)) {
		throw new Error(
			'PostgreSQL connection reached a different database. Refusing administrative changes.',
		);
	}
}

async function connectFirstSuccessful(
	urls: string[],
	connect: ConnectPostgres,
): Promise<PostgresSql> {
	let lastError: unknown;

	for (const candidate of urls) {
		const sql = connect(candidate);

		try {
			await verifyDatabase(sql, candidate);

			return sql;
		} catch (error) {
			lastError = error;
			await closePostgres(sql);
		}
	}

	throw lastError instanceof Error
		? lastError
		: new Error(
				'Could not open a Postgres superuser connection for CREATE ROLE / CREATE DATABASE / GRANT. Set MIGRATION_DATABASE_URL.',
			);
}

async function openPostgresAdminConnection(options: PostgresAdminOptions): Promise<PostgresSql> {
	const connect = options.connect ?? defaultConnect;

	const target = resolveTargetDatabaseName(options);

	const candidates = uniqueUrls(
		postgresAdminUrls(options).map((url) =>
			target ? (withPostgresDatabaseName(url, target) ?? url) : url,
		),
	);

	return await connectFirstSuccessful(candidates, connect);
}

async function openPostgresMaintenanceConnection(
	options: PostgresAdminOptions,
): Promise<PostgresSql> {
	const connect = options.connect ?? defaultConnect;

	const candidates: Array<string | null> = [];

	for (const url of postgresAdminUrls(options)) {
		candidates.push(withPostgresDatabaseName(url, 'postgres'));
		candidates.push(withPostgresDatabaseName(url, 'template1'));
		candidates.push(url);
	}

	return await connectFirstSuccessful(uniqueUrls(candidates), connect);
}

function postgresAppRoleCreateSql(options: { role?: string; password?: string } = {}): string {
	const role = assertSafeSqlIdentifier(options.role ?? POSTGRES_APP_ROLE, 'role name');

	const password = quoteSqlLiteral(options.password ?? POSTGRES_APP_ROLE_PASSWORD);

	return `DO $$
BEGIN
  -- pg_authid is shared across databases. Database-local advisory locks cannot
  -- serialize a cluster-global role. This lock permits readers and lasts until commit.
  LOCK TABLE pg_catalog.pg_authid IN SHARE ROW EXCLUSIVE MODE;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
    CREATE ROLE ${role} LOGIN PASSWORD ${password}
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  ELSE
    ALTER ROLE ${role} WITH LOGIN PASSWORD ${password}
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$$`;
}

// Database-wide: ACL tuples can be shared by grants to different roles.
// Acquire before the role catalog lock so provisioning and delegated grants agree on order.
const POSTGRES_PRIVILEGE_LOCK_SQL =
	"SELECT pg_advisory_xact_lock(hashtext('strata:postgres-privileges'), hashtext(current_database()))";

type PostgresAppRoleGrants = { database: string; role?: string; rls?: boolean };

function postgresRlsAppTableGrants(role: string): string {
	// Shared tables with explicit runtime callers. Tenant resolution, failed-job recovery,
	// migration tracking writes and initial-admin provisioning have separate owners.
	return `DO $strata_runtime_grants$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT c.oid, c.relname,
      CASE c.relname
        WHEN 'framework_migrations' THEN 'SELECT'
        WHEN 'auth_saml_assertions' THEN 'SELECT, INSERT, DELETE'
        WHEN 'webhooks' THEN 'SELECT'
        WHEN 'webhook_deliveries' THEN 'INSERT'
        WHEN 'subscription' THEN CASE WHEN c.relrowsecurity AND c.relforcerowsecurity THEN 'SELECT' END
        WHEN 'strata_outbox_event' THEN CASE WHEN c.relrowsecurity AND c.relforcerowsecurity THEN 'SELECT, INSERT' END
        WHEN 'strata_outbox_delivery' THEN CASE WHEN c.relrowsecurity AND c.relforcerowsecurity THEN 'SELECT, INSERT' END
        WHEN 'audit_log' THEN CASE WHEN c.relrowsecurity AND c.relforcerowsecurity THEN 'SELECT, INSERT' END
        WHEN 'failed_job' THEN NULL
        WHEN 'tenant' THEN NULL
        WHEN 'initial_admin_provisioning' THEN NULL
        WHEN 'stripe_webhook_event' THEN NULL
        ELSE CASE WHEN c.relrowsecurity AND c.relforcerowsecurity THEN 'SELECT, INSERT, UPDATE, DELETE' END
      END AS privileges
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    IF target.privileges IS NOT NULL THEN
      EXECUTE format('GRANT %s ON TABLE public.%I TO %I', target.privileges, target.relname, '${role}');
      IF target.privileges LIKE '%INSERT%' THEN
        DECLARE
          sequence record;
        BEGIN
          FOR sequence IN
            SELECT n.nspname, s.relname
            FROM pg_depend d
            JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
            JOIN pg_namespace n ON n.oid = s.relnamespace
            WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
              AND d.refobjid = target.oid AND d.deptype IN ('a', 'i') AND n.nspname = 'public'
          LOOP
            EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %I.%I TO %I', sequence.nspname, sequence.relname, '${role}');
          END LOOP;
        END;
      END IF;
    END IF;
  END LOOP;
END
$strata_runtime_grants$;`;
}

function postgresAppRolePrivilegeSql(options: PostgresAppRoleGrants): string {
	const database = assertSafeSqlIdentifier(options.database, 'database name');

	const role = assertSafeSqlIdentifier(options.role ?? POSTGRES_APP_ROLE, 'role name');

	const grants = options.rls
		? postgresRlsAppTableGrants(role)
		: `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role};
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${role};`;

	return `GRANT CONNECT ON DATABASE ${database} TO ${role};
GRANT USAGE ON SCHEMA public TO ${role};
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM ${role};
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM ${role};
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM ${role};
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM ${role};
${grants}
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${role};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO ${role};
`;
}

function postgresAppRoleSql(options: PostgresAppRoleGrants & { password?: string }): string {
	const privileges = postgresAppRolePrivilegeSql(options);

	return `-- Application login role. FORCE RLS applies because this role is NOSUPERUSER and NOBYPASSRLS.
-- Superuser remains for CREATE ROLE / CREATE DATABASE / GRANT / migrate / migrate:fresh DROP.
-- This script is repeatable on an already-existing volume (not only docker-entrypoint-initdb.d).
${POSTGRES_PRIVILEGE_LOCK_SQL};
${postgresAppRoleCreateSql(options)};

${privileges}
`;
}

async function grantPostgresAppRolePrivileges(
	sql: PostgresSql,
	options: PostgresAppRoleGrants,
): Promise<void> {
	// A single native SQL batch is atomic, also when composed inside a caller transaction.
	// Grant-only owners can acquire the advisory lock without role-administration privileges.
	const privileges = postgresAppRolePrivilegeSql(options);

	await sql.unsafe(`${POSTGRES_PRIVILEGE_LOCK_SQL};\n${privileges}`);
}

async function ensurePostgresAppRole(
	sql: PostgresSql,
	options: PostgresAppRoleGrants & { password?: string },
): Promise<void> {
	// One batch keeps the catalog lock through the grants too, including default
	// ACL updates that would otherwise race on concurrent calls in the same database.
	await sql.unsafe(postgresAppRoleSql(options));
}

async function ensurePostgresDatabaseAndAppRole(options: {
	runtimeUrl: string;
	migrationUrl?: string;
	role?: string;
	password?: string;
	rls?: boolean;
	connect?: ConnectPostgres;
}): Promise<string> {
	const name = postgresDatabaseNameFromUrl(options.runtimeUrl);

	const maintenance = await openPostgresMaintenanceConnection(options);

	try {
		const rows = await maintenance.unsafe<{ ok: number }>(
			'SELECT 1 AS ok FROM pg_database WHERE datname = $1',
			[name],
		);

		if (rows.length === 0) {
			await maintenance.unsafe(`CREATE DATABASE ${name}`);
		}
	} finally {
		await closePostgres(maintenance);
	}

	const admin = await openPostgresAdminConnection(options);

	try {
		await ensurePostgresAppRole(admin, {
			database: name,
			role: options.role,
			rls: options.rls,
			password: options.password ?? process.env.STRATA_APP_PASSWORD ?? POSTGRES_APP_ROLE_PASSWORD,
		});
	} finally {
		await closePostgres(admin);
	}

	return options.runtimeUrl;
}

async function dropPostgresTablesAsAdmin(
	tables: readonly string[],
	options: PostgresAdminOptions,
): Promise<void> {
	const safeTables = tables.map((table) => assertSafeSqlIdentifier(table, 'table name'));

	const sql = await openPostgresAdminConnection(options);

	try {
		for (const table of safeTables) {
			await sql.unsafe(`DROP TABLE IF EXISTS ${table} CASCADE`);
		}
	} finally {
		await closePostgres(sql);
	}
}

const POSTGRES_RUNTIME_ROLE_SQL = `SELECT current_user AS rolname, r.rolsuper, r.rolbypassrls,
 EXISTS (SELECT 1 FROM pg_class c WHERE c.relrowsecurity AND pg_has_role(r.oid,c.relowner,'MEMBER')) AS owns_rls_tables,
 EXISTS (SELECT 1 FROM pg_roles b WHERE (b.rolsuper OR b.rolbypassrls)
   AND b.oid <> r.oid AND pg_has_role(r.oid,b.oid,'MEMBER')) AS has_privileged_membership
 FROM pg_roles r WHERE r.rolname = current_user`;

async function inspectCurrentPostgresRole(sql: PostgresSql): Promise<LivePostgresRole | null> {
	const rows = await sql.unsafe<LivePostgresRole>(POSTGRES_RUNTIME_ROLE_SQL);

	return rows[0] ?? null;
}

function assertPostgresRoleCannotBypassRls(
	role: LivePostgresRole | null,
	source = 'DATABASE_URL',
): asserts role is LivePostgresRole {
	if (
		!role ||
		typeof role.rolname !== 'string' ||
		!role.rolname.trim() ||
		typeof role.owns_rls_tables !== 'boolean' ||
		typeof role.has_privileged_membership !== 'boolean' ||
		typeof role.rolsuper !== 'boolean' ||
		typeof role.rolbypassrls !== 'boolean'
	) {
		throw new Error(
			`Production startup blocked: could not inspect the live Postgres role for ${source}.`,
		);
	}

	if (role.owns_rls_tables && !role.rolsuper) {
		throw new Error(
			`Production startup blocked: ${source} role ${role.rolname} owns RLS tables directly or through membership. Use a separate migration owner.`,
		);
	}

	if (role.rolsuper || role.rolbypassrls) {
		throw new Error(
			`Production startup blocked: ${source} role ${role.rolname} is rolsuper or rolbypassrls. FORCE RLS does not apply. Use a NOBYPASSRLS login role.`,
		);
	}

	if (role.has_privileged_membership) {
		throw new Error(
			`Production startup blocked: ${source} role ${role.rolname} is a member of a privileged role (SUPERUSER or BYPASSRLS). Revoke direct and indirect memberships.`,
		);
	}
}

export type { ConnectPostgres, LivePostgresRole, PostgresSql };
export {
	assertPostgresRoleCannotBypassRls,
	assertSafeSqlIdentifier,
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
	POSTGRES_SUPERUSER_PASSWORD,
	postgresAdminUrls,
	postgresAppRoleCreateSql,
	postgresAppRoleSql,
	postgresDatabaseNameFromUrl,
	postgresUrlUsername,
	quoteSqlLiteral,
};
