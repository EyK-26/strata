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

const RUNTIME_DML = 'SELECT, INSERT, UPDATE, DELETE';

/**
 * Framework tables in an RLS database, with the runtime privileges each one receives.
 * `forced` grants only while the table forces RLS; `null` keeps the table behind the
 * operations or migration connection. Every other table with row security enabled or a
 * policy is tenant-owned: it receives runtime DML only while it forces RLS, so turning FORCE
 * off (or disabling RLS while policies remain) withdraws access until FORCE is restored.
 * Plain tables (no row security, no policy) are application-owned and keep the grants their
 * own migrations write.
 */
const POSTGRES_RLS_FRAMEWORK_TABLES: Readonly<
	Record<string, { privileges: string; forced?: true } | null>
> = Object.freeze({
	api_tokens: { privileges: RUNTIME_DML, forced: true },
	audit_log: { privileges: 'SELECT, INSERT', forced: true },
	auth_one_time_tokens: { privileges: RUNTIME_DML, forced: true },
	auth_passkey_challenges: { privileges: RUNTIME_DML, forced: true },
	auth_passkeys: { privileges: RUNTIME_DML, forced: true },
	auth_saml_assertions: { privileges: 'SELECT, INSERT, DELETE' },
	failed_job: null,
	framework_migrations: { privileges: 'SELECT' },
	initial_admin_provisioning: null,
	sessions: { privileges: RUNTIME_DML, forced: true },
	strata_encryption_rotation: null,
	strata_outbox_delivery: { privileges: 'SELECT, INSERT', forced: true },
	strata_outbox_event: { privileges: 'SELECT, INSERT', forced: true },
	stripe_webhook_event: { privileges: 'INSERT' },
	subscription: { privileges: 'SELECT', forced: true },
	tenant: null,
	users: { privileges: RUNTIME_DML, forced: true },
	webhook_deliveries: { privileges: 'INSERT' },
	webhooks: { privileges: 'SELECT' },
	workspace_memberships: { privileges: RUNTIME_DML, forced: true },
});

const FORCED_RLS = 'c.relrowsecurity AND c.relforcerowsecurity';

// A table that has, or had, tenant isolation: row security on, or a policy left behind.
const TENANT_OWNED =
	'c.relrowsecurity OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid)';

function postgresRlsAppTableGrants(role: string): string {
	// Shared tables with explicit runtime callers. Tenant resolution, failed-job recovery,
	// migration tracking writes and initial-admin provisioning have separate owners.
	// Only framework tables and tenant-owned tables are managed: revoked, then granted again.
	// A tenant-owned table that no longer forces RLS is left with no runtime grant.
	const cases = Object.entries(POSTGRES_RLS_FRAMEWORK_TABLES).map(([table, grant]) => {
		const privileges = grant
			? grant.forced
				? `CASE WHEN ${FORCED_RLS} THEN '${grant.privileges}' END`
				: `'${grant.privileges}'`
			: 'NULL';

		return `        WHEN '${table}' THEN ${privileges}`;
	});

	const names = Object.keys(POSTGRES_RLS_FRAMEWORK_TABLES)
		.map((table) => `'${table}'`)
		.join(', ');

	return `DO $strata_runtime_grants$
DECLARE
  target record;
  sequence record;
  excess record;
BEGIN
  FOR target IN
    SELECT c.oid, c.relname,
      CASE c.relname
${cases.join('\n')}
        ELSE CASE WHEN ${FORCED_RLS} THEN '${RUNTIME_DML}' END
      END AS privileges
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      AND (c.relname IN (${names}) OR ${TENANT_OWNED})
  LOOP
    EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE public.%I FROM %I', target.relname, '${role}');
    IF target.privileges IS NOT NULL THEN
      EXECUTE format('GRANT %s ON TABLE public.%I TO %I', target.privileges, target.relname, '${role}');
    END IF;
    FOR sequence IN
      SELECT n.nspname, s.relname
      FROM pg_depend d
      JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
      JOIN pg_namespace n ON n.oid = s.relnamespace
      WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
        AND d.refobjid = target.oid AND d.deptype IN ('a', 'i') AND n.nspname = 'public'
    LOOP
      EXECUTE format('REVOKE ALL PRIVILEGES ON SEQUENCE %I.%I FROM %I', sequence.nspname, sequence.relname, '${role}');
      IF target.privileges LIKE '%INSERT%' THEN
        EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %I.%I TO %I', sequence.nspname, sequence.relname, '${role}');
      END IF;
    END LOOP;
  END LOOP;
  -- Application tables keep their row privileges; the runtime role never keeps TRUNCATE,
  -- REFERENCES, TRIGGER or MAINTAIN on any table, nor UPDATE (setval) on any sequence.
  FOR excess IN
    SELECT c.relname, c.relkind, a.privilege_type
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) a
    WHERE n.nspname = 'public'
      AND a.grantee = (SELECT r.oid FROM pg_roles r WHERE r.rolname = '${role}')
      AND (
        (c.relkind IN ('r', 'p') AND a.privilege_type NOT IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE'))
        OR (c.relkind = 'S' AND a.privilege_type = 'UPDATE')
      )
  LOOP
    EXECUTE format('REVOKE %s ON %s public.%I FROM %I', excess.privilege_type,
      CASE WHEN excess.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, excess.relname, '${role}');
  END LOOP;
END
$strata_runtime_grants$;`;
}

/**
 * The audit log is append-only for the runtime role of a database without RLS: it keeps
 * SELECT and INSERT, and may only mark rows exported. The RLS branch grants SELECT, INSERT.
 */
function appendOnlyAuditLogSql(role: string): string {
	return `DO $strata_audit_grants$
BEGIN
  IF to_regclass('public.audit_log') IS NOT NULL THEN
    REVOKE UPDATE, DELETE ON TABLE public.audit_log FROM ${role};
    IF EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'audit_log' AND column_name = 'exported_at') THEN
      GRANT UPDATE (exported_at) ON TABLE public.audit_log TO ${role};
    END IF;
  END IF;
END
$strata_audit_grants$;`;
}

function postgresAppRolePrivilegeSql(options: PostgresAppRoleGrants): string {
	const database = assertSafeSqlIdentifier(options.database, 'database name');

	const role = assertSafeSqlIdentifier(options.role ?? POSTGRES_APP_ROLE, 'role name');

	// RLS: application-owned tables keep their own grants. Without RLS the runtime role
	// owns DML on every table, so every table is reset to exactly that.
	const grants = options.rls
		? postgresRlsAppTableGrants(role)
		: `REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM ${role};
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM ${role};
GRANT ${RUNTIME_DML} ON ALL TABLES IN SCHEMA public TO ${role};
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ${RUNTIME_DML} ON TABLES TO ${role};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${role};
${appendOnlyAuditLogSql(role)}`;

	return `GRANT CONNECT ON DATABASE ${database} TO ${role};
GRANT USAGE ON SCHEMA public TO ${role};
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
	POSTGRES_RLS_FRAMEWORK_TABLES,
	POSTGRES_SUPERUSER_PASSWORD,
	postgresAdminUrls,
	postgresAppRoleCreateSql,
	postgresAppRoleSql,
	postgresDatabaseNameFromUrl,
	postgresUrlUsername,
	quoteSqlLiteral,
};
