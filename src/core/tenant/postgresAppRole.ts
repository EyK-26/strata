import { createBunSqlPool } from '../database/bunSql';
import {
	assertSupportedPostgresVersion,
	POSTGRES_SERVER_VERSION_SQL,
	type PostgresServerVersionRow,
} from '../database/postgresVersion';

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

const POSTGRES_SYSTEM_DATABASES: readonly string[] = Object.freeze([
	'postgres',
	'template0',
	'template1',
]);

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
	/** TEMPORARY on the current database: a temporary table can shadow an RLS table. */
	can_create_temp?: boolean;
};

type PostgresAdminOptions = {
	runtimeUrl: string;
	/** An explicit administrative URL. When set it is the only candidate tried. */
	migrationUrl?: string;
	superuserPassword?: string;
	/** From the caller's environment: production never guesses development credentials. */
	production: boolean;
	connect?: ConnectPostgres;
	/** Reports that a guessed development credential opened the connection (default `console.warn`). */
	warn?: (message: string) => void;
};

/** PostgreSQL truncates longer identifiers to this many bytes (NAMEDATALEN - 1). */
const POSTGRES_IDENTIFIER_MAX_BYTES = 63;

/**
 * Any name PostgreSQL can store is accepted, provided it is always quoted: reserved words
 * (`user`, `order`), uppercase and digit-leading names included. A name PostgreSQL would
 * truncate is refused, so the truncated name is never compared with the configured one.
 */
function assertPostgresIdentifier(identifier: string, label: string): string {
	if (typeof identifier !== 'string' || !identifier || identifier.includes('\0')) {
		throw new Error(`Refusing invalid Postgres ${label}: ${JSON.stringify(identifier)}.`);
	}

	const bytes = Buffer.byteLength(identifier, 'utf8');

	if (bytes > POSTGRES_IDENTIFIER_MAX_BYTES) {
		throw new Error(
			`Postgres ${label} ${JSON.stringify(identifier)} is ${bytes} bytes long; PostgreSQL limits identifiers to ${POSTGRES_IDENTIFIER_MAX_BYTES} bytes and would truncate it. Choose a shorter name.`,
		);
	}

	return identifier;
}

function quoteSqlIdentifier(identifier: string, label = 'identifier'): string {
	return `"${assertPostgresIdentifier(identifier, label).replaceAll('"', '""')}"`;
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
		throw new Error('DATABASE_URL is not a valid URL.');
	}

	if (!name) {
		throw new Error('DATABASE_URL is missing a database name.');
	}

	return assertPostgresIdentifier(name, 'database name');
}

/** Maintenance databases may be used for administrative connections, but never as app targets. */
function assertPostgresApplicationDatabase(name: string): string {
	if (POSTGRES_SYSTEM_DATABASES.includes(name)) {
		throw new Error('A PostgreSQL system database cannot be used as an application database.');
	}

	return name;
}

function withPostgresUrlCredentials(raw: string, username: string, password: string): string {
	const url = new URL(raw);

	url.username = username;
	url.password = password;

	return url.toString();
}

function withPostgresDatabaseName(raw: string, database?: string): string {
	if (!isPostgresUrl(raw)) {
		throw new Error('The administrative database URL must be a PostgreSQL URL.');
	}

	const url = new URL(raw);

	url.pathname = `/${encodeURIComponent(database ?? postgresDatabaseNameFromUrl(raw))}`;

	return url.toString();
}

/** Resolve the application database on the administrative endpoint without opening a connection. */
function resolvePostgresAdminUrl(runtimeUrl: string, migrationUrl?: string): string {
	const administrative = migrationUrl?.trim() || runtimeUrl.trim();

	const database = isPostgresUrl(runtimeUrl) ? postgresDatabaseNameFromUrl(runtimeUrl) : undefined;

	const resolved = withPostgresDatabaseName(administrative, database);

	assertPostgresApplicationDatabase(postgresDatabaseNameFromUrl(resolved));

	return resolved;
}

type AdminCandidate = {
	readonly url: string;
	/** Where the credentials came from, for warnings and errors; never the password. */
	readonly source: string;
	readonly guessed: boolean;
};

function postgresAdminCandidates(
	options: Omit<PostgresAdminOptions, 'connect' | 'warn'>,
): AdminCandidate[] {
	const migrationUrl = options.migrationUrl?.trim() ?? '';

	// An explicit administrative URL is the only one tried: when it fails, the failure is
	// reported instead of retrying with guessed credentials against the runtime host.
	if (migrationUrl) {
		return [{ url: migrationUrl, source: 'MIGRATION_DATABASE_URL', guessed: false }];
	}

	if (!isPostgresUrl(options.runtimeUrl)) {
		return [];
	}

	const superuserPassword = options.superuserPassword?.trim()
		? options.superuserPassword
		: undefined;

	// Production may use only explicitly configured administrative credentials.
	if (options.production && !superuserPassword) {
		return [];
	}

	return [
		{
			url: withPostgresUrlCredentials(
				options.runtimeUrl,
				'postgres',
				superuserPassword ?? POSTGRES_SUPERUSER_PASSWORD,
			),
			source: superuserPassword
				? 'the configured superuser password'
				: 'the development superuser password',
			guessed: !superuserPassword,
		},
	];
}

/** Administrative URLs in the order they are tried. */
function postgresAdminUrls(options: Omit<PostgresAdminOptions, 'connect' | 'warn'>): string[] {
	return [...new Set(postgresAdminCandidates(options).map(({ url }) => url))];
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

/** `user@host:port/database`, never the password; an unparsable URL is not echoed. */
function describePostgresUrl(raw: string): string {
	try {
		const url = new URL(raw);

		return `${decodeURIComponent(url.username) || '(no user)'}@${url.host}${decodeURIComponent(url.pathname)}`;
	} catch {
		return 'an unparsable URL';
	}
}

function failureMessage(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}

	return typeof error === 'string' ? error : 'unknown error';
}

async function connectFirstSuccessful(
	candidates: readonly AdminCandidate[],
	connect: ConnectPostgres,
	warn: (message: string) => void,
): Promise<PostgresSql> {
	const failures: Array<{ candidate: AdminCandidate; error: unknown }> = [];

	for (const candidate of candidates) {
		const sql = connect(candidate.url);

		try {
			await verifyDatabase(sql, candidate.url);
		} catch (error) {
			failures.push({ candidate, error });
			await closePostgres(sql);

			continue;
		}

		try {
			// A reachable server older than the minimum is not a candidate problem: stop before any change.
			const [version] = await sql.unsafe<PostgresServerVersionRow>(POSTGRES_SERVER_VERSION_SQL);

			assertSupportedPostgresVersion(version);
		} catch (error) {
			await closePostgres(sql);

			throw error;
		}

		if (candidate.guessed) {
			warn(
				`MIGRATION_DATABASE_URL is not set; administrative changes use ${describePostgresUrl(candidate.url)} with ${candidate.source}. Set MIGRATION_DATABASE_URL to choose the migration credential explicitly.`,
			);
		}

		return sql;
	}

	if (!failures.length) {
		throw new Error(
			'Could not open a Postgres superuser connection for CREATE ROLE / CREATE DATABASE / GRANT. Set MIGRATION_DATABASE_URL.',
		);
	}

	// Every candidate's failure is reported with its reason, so a "password authentication
	// failed" never hides a missing or misnamed database.
	const lines = failures.map(
		({ candidate, error }) =>
			`- ${describePostgresUrl(candidate.url)} (${candidate.source}): ${failureMessage(error)}`,
	);

	throw new AggregateError(
		failures.map(({ error }) => error),
		`Could not open an administrative PostgreSQL connection. Tried:\n${lines.join('\n')}`,
	);
}

function uniqueCandidates(candidates: readonly AdminCandidate[]): AdminCandidate[] {
	const seen = new Set<string>();

	return candidates.filter((candidate) => {
		if (seen.has(candidate.url)) {
			return false;
		}

		seen.add(candidate.url);

		return true;
	});
}

function onDatabase(candidate: AdminCandidate, database: string): AdminCandidate {
	const url = withPostgresDatabaseName(candidate.url, database);

	return { ...candidate, url };
}

async function openPostgresAdminConnection(options: PostgresAdminOptions): Promise<PostgresSql> {
	const connect = options.connect ?? defaultConnect;

	const candidates = uniqueCandidates(
		postgresAdminCandidates(options).map((candidate) => ({
			...candidate,
			url: resolvePostgresAdminUrl(options.runtimeUrl, candidate.url),
		})),
	);

	return await connectFirstSuccessful(candidates, connect, options.warn ?? console.warn);
}

async function openPostgresMaintenanceConnection(
	options: PostgresAdminOptions,
): Promise<PostgresSql> {
	const connect = options.connect ?? defaultConnect;

	const candidates: AdminCandidate[] = [];

	for (const candidate of postgresAdminCandidates(options)) {
		candidates.push(onDatabase(candidate, 'postgres'));
		candidates.push(onDatabase(candidate, 'template1'));
		candidates.push(candidate);
	}

	return await connectFirstSuccessful(
		uniqueCandidates(candidates),
		connect,
		options.warn ?? console.warn,
	);
}

/** Roles reachable by membership, including SET ROLE and non-inheriting edges.
 * UNION visits each role once, including when a cluster contains membership diamonds.
 * The root is a trusted SQL expression supplied by the catalog queries below.
 */
function postgresRoleMembershipsSql(root: string): string {
	return `SELECT oid FROM pg_roles WHERE ${root}
  UNION
  SELECT m.roleid FROM pg_auth_members m JOIN memberships r ON r.oid = m.member`;
}

/** Shared catalog predicate, evaluated against the fixed pg_roles alias `p`.
 * BYPASSRLS is checked separately: operations credentials deliberately require it.
 * Ordinary application groups remain supported; broad predefined authority does not.
 */
const POSTGRES_ADMINISTRATIVE_ROLE_SQL = `p.rolsuper OR p.rolcreatedb OR p.rolcreaterole
    OR p.rolreplication
    OR p.rolname IN ('pg_read_all_data', 'pg_write_all_data',
      'pg_monitor', 'pg_read_all_settings', 'pg_read_all_stats', 'pg_stat_scan_tables',
      'pg_execute_server_program', 'pg_read_server_files', 'pg_write_server_files',
      'pg_signal_backend', 'pg_signal_autovacuum_worker', 'pg_checkpoint',
      'pg_create_subscription', 'pg_use_reserved_connections', 'pg_maintain')
    OR EXISTS (SELECT 1 FROM pg_database d WHERE d.datdba = p.oid)
    OR EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspowner = p.oid)
    OR EXISTS (SELECT 1 FROM pg_class c WHERE c.relowner = p.oid)`;

/** Read-only so inappropriate pre-existing roles fail before database creation. */
function postgresRestrictedRuntimeRoleSql(name: string): string {
	return `WITH RECURSIVE memberships(oid) AS (
  ${postgresRoleMembershipsSql(`rolname = ${quoteSqlLiteral(name)}`)}
)
SELECT EXISTS (
  SELECT 1 FROM pg_roles runtime WHERE runtime.rolname = ${quoteSqlLiteral(name)}
    AND (NOT runtime.rolcanlogin OR EXISTS (
      SELECT 1 FROM memberships m JOIN pg_roles p ON p.oid = m.oid
      WHERE ${POSTGRES_ADMINISTRATIVE_ROLE_SQL} OR p.rolbypassrls
    ) OR EXISTS (
      SELECT 1 FROM pg_auth_members m JOIN memberships r ON r.oid = m.member
      WHERE m.admin_option
    ) OR EXISTS (
      SELECT 1 FROM memberships m
      WHERE has_schema_privilege(m.oid, 'public', 'CREATE')
    ))
) AS inappropriate`;
}

async function assertRestrictedRuntimeRole(sql: PostgresSql, name: string): Promise<void> {
	const [role] = await sql.unsafe<{ inappropriate: boolean }>(
		postgresRestrictedRuntimeRoleSql(name),
	);

	if (role?.inappropriate) {
		throw new Error('The configured runtime role must be a restricted PostgreSQL login.');
	}
}

const ROLE_BLOCK_TAG = '$strata_role$';

function postgresAppRoleCreateSql(
	options: {
		role?: string;
		password?: string;
		preserveExistingRole?: boolean;
	} = {},
): string {
	const name = assertPostgresIdentifier(options.role ?? POSTGRES_APP_ROLE, 'role name');

	const role = quoteSqlIdentifier(name);

	const password = quoteSqlLiteral(options.password ?? POSTGRES_APP_ROLE_PASSWORD);

	// Both are embedded in a dollar-quoted block, which only its own tag can end.
	if (`${role}${password}`.includes(ROLE_BLOCK_TAG) || password.includes('\0')) {
		throw new Error(
			`Postgres role names and passwords cannot contain ${ROLE_BLOCK_TAG} or a NUL character.`,
		);
	}

	const existingRole = options.preserveExistingRole
		? ''
		: `ELSE
    ALTER ROLE ${role} WITH LOGIN PASSWORD ${password}
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS;
`;

	return `DO ${ROLE_BLOCK_TAG}
BEGIN
  -- pg_authid is shared across databases. Database-local advisory locks cannot
  -- serialize a cluster-global role. This lock permits readers and lasts until commit.
  LOCK TABLE pg_catalog.pg_authid IN SHARE ROW EXCLUSIVE MODE;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${quoteSqlLiteral(name)}) THEN
    CREATE ROLE ${role} LOGIN PASSWORD ${password}
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS;
  ${existingRole}  END IF;
  IF (${postgresRestrictedRuntimeRoleSql(name)}) THEN
    RAISE EXCEPTION 'The configured runtime role must be a restricted PostgreSQL login.';
  END IF;
END
${ROLE_BLOCK_TAG}`;
}

// Database-wide: ACL tuples can be shared by grants to different roles.
// Acquire before the role catalog lock so provisioning and delegated grants agree on order.
const POSTGRES_PRIVILEGE_LOCK_SQL =
	"SELECT pg_advisory_xact_lock(hashtext('strata:postgres-privileges'), hashtext(current_database()))";

/** Row privileges a runtime-grant declaration may give the runtime role. */
type PostgresRuntimePrivilege = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';

/**
 * The runtime role's privileges on one table of an RLS database. `forced` grants only while
 * the table forces row-level security. `shared` marks a table every tenant shares by design,
 * which the isolation check does not refuse. `null` keeps the table behind the operations or
 * migration connection.
 */
type PostgresRuntimeTableGrant = {
	readonly privileges: readonly PostgresRuntimePrivilege[];
	readonly forced?: boolean;
	readonly shared?: boolean;
} | null;

/** Runtime grants an application declares for the tables its own migrations create. */
type PostgresRuntimeGrants = Readonly<Record<string, PostgresRuntimeTableGrant>>;

type PostgresAppRoleGrants = {
	database: string;
	role?: string;
	rls?: boolean;
	/**
	 * RLS only: the application's own tables whose runtime privileges differ from the
	 * tenant-owned default. Framework tables cannot be redeclared.
	 */
	runtimeGrants?: PostgresRuntimeGrants;
	/**
	 * RLS only: refuse (rolling the grants back) when the runtime role can reach a relation
	 * without forced row security, except the listed application-owned shared relations.
	 */
	unisolatedTables?: { readonly exempt: readonly string[] };
};

const RUNTIME_PRIVILEGES: readonly PostgresRuntimePrivilege[] = Object.freeze([
	'SELECT',
	'INSERT',
	'UPDATE',
	'DELETE',
]);

const RUNTIME_DML = RUNTIME_PRIVILEGES.join(', ');

/**
 * Framework tables in an RLS database, with the runtime privileges each one receives.
 * Application tables are declared by the application (`runtimeGrants`). Every other table
 * with row security enabled or a policy is tenant-owned: it receives runtime DML only while
 * it forces RLS, so turning FORCE off (or disabling RLS while policies remain) withdraws
 * access until FORCE is restored. Plain tables (no row security, no policy, no declaration)
 * keep the grants their own migrations write.
 */
const POSTGRES_RLS_FRAMEWORK_TABLES: PostgresRuntimeGrants = Object.freeze({
	api_tokens: { privileges: RUNTIME_PRIVILEGES, forced: true },
	audit_log: { privileges: ['SELECT', 'INSERT'], forced: true },
	auth_one_time_tokens: { privileges: RUNTIME_PRIVILEGES, forced: true },
	auth_saml_assertions: { privileges: ['SELECT', 'INSERT', 'DELETE'], shared: true },
	auth_saml_requests: { privileges: ['SELECT', 'INSERT', 'DELETE'], shared: true },
	auth_external_identities: { privileges: ['SELECT', 'INSERT'], forced: true },
	auth_scim_profiles: { privileges: RUNTIME_PRIVILEGES, forced: true },
	failed_job: null,
	framework_migrations: { privileges: ['SELECT'], shared: true },
	sessions: { privileges: RUNTIME_PRIVILEGES, forced: true },
	strata_encryption_rotation: null,
	strata_outbox_delivery: { privileges: ['SELECT', 'INSERT'], forced: true },
	strata_outbox_event: { privileges: ['SELECT', 'INSERT'], forced: true },
	tenant: null,
});

type RuntimeTableGrant = { privileges: string; forced: boolean; shared: boolean } | null;

const OPTIONAL_FLAG: readonly unknown[] = [undefined, true, false];

function runtimeTableGrant(table: string, grant: unknown): RuntimeTableGrant {
	if (grant === null) {
		return null;
	}

	const privileges: unknown = Reflect.get(Object(grant), 'privileges');

	const forced: unknown = Reflect.get(Object(grant), 'forced');

	const shared: unknown = Reflect.get(Object(grant), 'shared');

	if (
		!Array.isArray(privileges) ||
		privileges.length === 0 ||
		privileges.some((privilege) => !RUNTIME_PRIVILEGES.includes(privilege)) ||
		!OPTIONAL_FLAG.includes(forced) ||
		!OPTIONAL_FLAG.includes(shared)
	) {
		throw new TypeError(
			`The runtime grant for table ${JSON.stringify(table)} must be null or { privileges, forced?, shared? } with privileges from ${RUNTIME_DML}.`,
		);
	}

	return {
		privileges: RUNTIME_PRIVILEGES.filter((privilege) => privileges.includes(privilege)).join(', '),
		forced: forced === true,
		shared: shared === true,
	};
}

/** Framework tables, then the application's declarations; a table is declared once. */
function rlsRuntimeTableGrants(
	declared: PostgresRuntimeGrants = {},
): ReadonlyMap<string, RuntimeTableGrant> {
	const tables = new Map<string, RuntimeTableGrant>();

	for (const [table, grant] of [
		...Object.entries(POSTGRES_RLS_FRAMEWORK_TABLES),
		...Object.entries(declared),
	]) {
		assertPostgresIdentifier(table, 'table name');

		// Table names are literals inside the dollar-quoted grant and isolation blocks.
		if (
			table.includes(GRANTS_BLOCK_TAG) ||
			table.includes(TENANT_SCHEMA_BLOCK_TAG) ||
			table.includes('$strata_runtime_effective$')
		) {
			throw new TypeError(`Refusing runtime grant table name ${JSON.stringify(table)}.`);
		}

		if (tables.has(table)) {
			throw new TypeError(
				`Table ${JSON.stringify(table)} is a framework table; remove it from the application's runtime grants.`,
			);
		}

		tables.set(table, runtimeTableGrant(table, grant));
	}

	return tables;
}

const FORCED_RLS = 'c.relrowsecurity AND c.relforcerowsecurity';

// A table that has, or had, tenant isolation: row security on, or a policy left behind.
const TENANT_OWNED =
	'c.relrowsecurity OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid)';

const GRANTS_BLOCK_TAG = '$strata_runtime_grants$';

function postgresRlsAppTableGrants(
	name: string,
	tables: ReadonlyMap<string, RuntimeTableGrant>,
): string {
	// The role is a literal inside the block; format('%I') quotes it as an identifier.
	const role = quoteSqlLiteral(name);

	// Shared tables with explicit runtime callers. Tenant resolution, failed-job recovery
	// and migration tracking writes have separate owners. Only declared tables and
	// tenant-owned tables are managed: revoked, then granted again.
	// A tenant-owned table that no longer forces RLS is left with no runtime grant.
	const cases = [...tables].map(([table, grant]) => {
		const privileges = grant
			? grant.forced
				? `CASE WHEN ${FORCED_RLS} THEN '${grant.privileges}' END`
				: `'${grant.privileges}'`
			: 'NULL';

		return `        WHEN ${quoteSqlLiteral(table)} THEN ${privileges}`;
	});

	const names = [...tables.keys()].map((table) => quoteSqlLiteral(table)).join(', ');

	return `DO ${GRANTS_BLOCK_TAG}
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
    EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE public.%I FROM %I', target.relname, ${role});
    IF target.privileges IS NOT NULL THEN
      EXECUTE format('GRANT %s ON TABLE public.%I TO %I', target.privileges, target.relname, ${role});
    END IF;
    FOR sequence IN
      SELECT n.nspname, s.relname
      FROM pg_depend d
      JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
      JOIN pg_namespace n ON n.oid = s.relnamespace
      WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
        AND d.refobjid = target.oid AND d.deptype IN ('a', 'i') AND n.nspname = 'public'
    LOOP
      EXECUTE format('REVOKE ALL PRIVILEGES ON SEQUENCE %I.%I FROM %I', sequence.nspname, sequence.relname, ${role});
      IF target.privileges LIKE '%INSERT%' THEN
        EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %I.%I TO %I', sequence.nspname, sequence.relname, ${role});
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
      AND a.grantee = (SELECT r.oid FROM pg_roles r WHERE r.rolname = ${role})
      AND (
        (c.relkind IN ('r', 'p') AND a.privilege_type NOT IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE'))
        OR (c.relkind = 'S' AND a.privilege_type = 'UPDATE')
      )
  LOOP
    EXECUTE format('REVOKE %s ON %s public.%I FROM %I', excess.privilege_type,
      CASE WHEN excess.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, excess.relname, ${role});
  END LOOP;
END
${GRANTS_BLOCK_TAG};`;
}

const TENANT_SCHEMA_BLOCK_TAG = '$strata_tenant_schema$';

type TenantSchemaOptions = Pick<PostgresAppRoleGrants, 'runtimeGrants' | 'unisolatedTables'>;

/**
 * Inspect public relations and tenant foreign keys without reading table data. Used both by
 * the restricted login during live validation and inside the administrative grant transaction.
 */
function postgresTenantSchemaProblemsSql(
	options: TenantSchemaOptions = {},
	runtimeRole?: string,
): string {
	const tables = rlsRuntimeTableGrants(options.runtimeGrants);

	const shared = [
		...[...tables].filter(([, grant]) => grant?.shared).map(([table]) => table),
		...(options.unisolatedTables?.exempt ?? []),
	];

	for (const table of shared) {
		assertPostgresIdentifier(table, 'shared relation name');

		if (table.includes(TENANT_SCHEMA_BLOCK_TAG)) {
			throw new TypeError('Invalid shared relation name.');
		}
	}

	const role = runtimeRole === undefined ? 'current_user' : quoteSqlLiteral(runtimeRole);

	const exempt = shared.map(quoteSqlLiteral).join(', ');

	const requiresIsolation = [...tables]
		.filter(([, grant]) => grant && !grant.forced && !grant.shared)
		.map(([name]) => quoteSqlLiteral(name))
		.join(', ');

	const declared = requiresIsolation ? `r.relname IN (${requiresIsolation}) OR ` : '';

	return `WITH RECURSIVE memberships(oid) AS (
  ${postgresRoleMembershipsSql(`rolname = ${role}`)}
), relations AS (
  SELECT c.oid, c.relname, c.relkind,
    (c.relrowsecurity AND c.relforcerowsecurity) AS forced,
    COALESCE(
      (SELECT substr(obj_description(p.oid, 'pg_policy'), length('strata:tenant-column=') + 1)
        FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation'
          AND starts_with(obj_description(p.oid, 'pg_policy'), 'strata:tenant-column=')),
      'tenant_id'
    ) AS tenant_column,
    COALESCE(
      (SELECT option_value::boolean FROM pg_options_to_table(c.reloptions)
        WHERE option_name = 'security_invoker'), false
    ) AS security_invoker
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
), unisolated AS (
  SELECT format('%I', r.relname) AS name,
    CASE r.relkind
      WHEN 'v' THEN 'view without security_invoker'
      WHEN 'm' THEN 'materialized view requires explicit shared ownership'
      WHEN 'f' THEN 'foreign table requires explicit shared ownership'
      ELSE 'table without forced row-level security or explicit shared ownership'
    END AS reason
  FROM relations r
  WHERE NOT r.forced AND NOT r.security_invoker AND r.relname NOT IN (${exempt})
    AND (${declared}EXISTS (
      SELECT 1 FROM memberships m
      WHERE has_any_column_privilege(m.oid, r.oid, 'SELECT, INSERT, UPDATE')
        OR has_table_privilege(m.oid, r.oid, 'DELETE')
    ))
), tenant_foreign_keys AS (
  SELECT format('%I.%I', child.relname, f.conname) AS name,
    'foreign key between tenant tables must pair their tenant columns' AS reason
  FROM pg_constraint f
  JOIN relations child ON child.oid = f.conrelid AND child.forced
  JOIN relations parent ON parent.oid = f.confrelid AND parent.forced
  JOIN pg_attribute source ON source.attrelid = child.oid
    AND source.attname = child.tenant_column AND source.attnum > 0 AND NOT source.attisdropped
  JOIN pg_attribute target ON target.attrelid = parent.oid
    AND target.attname = parent.tenant_column AND target.attnum > 0 AND NOT target.attisdropped
  WHERE f.contype = 'f'
    AND obj_description(f.oid, 'pg_constraint') IS DISTINCT FROM 'strata:cross-domain'
    AND NOT EXISTS (
      SELECT 1 FROM unnest(f.conkey, f.confkey) AS columns(child_column, parent_column)
      WHERE child_column = source.attnum AND parent_column = target.attnum
    )
)
SELECT name, reason FROM unisolated
UNION ALL
SELECT name, reason FROM tenant_foreign_keys
ORDER BY name, reason`;
}

function postgresTenantSchemaCheck(name: string, options: TenantSchemaOptions): string {
	return `DO ${TENANT_SCHEMA_BLOCK_TAG}
DECLARE
  found text;
BEGIN
  SELECT string_agg(format('%s (%s)', problem.name, problem.reason), ', ' ORDER BY problem.name)
    INTO found
    FROM (${postgresTenantSchemaProblemsSql(options, name)}) problem;
  IF found IS NOT NULL THEN
    RAISE EXCEPTION 'Runtime role % can reach a schema that fails tenant isolation validation: %', ${quoteSqlLiteral(name)}, found
      USING HINT = 'Force RLS, declare a deliberately shared relation, or use a tenant-scoped foreign key. See the tenancy guide.';
  END IF;
END
${TENANT_SCHEMA_BLOCK_TAG};`;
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
    GRANT UPDATE (exported_at) ON TABLE public.audit_log TO ${role};
  END IF;
END
$strata_audit_grants$;`;
}

/** Refuses, before any grant, an audit log the exporter could not mark as exported. */
const AUDIT_LOG_SHAPE_CHECK = `DO $strata_audit_shape$
BEGIN
  IF to_regclass('public.audit_log') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = to_regclass('public.audit_log') AND attname = 'exported_at' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'Table public.audit_log is missing the column exported_at, which the starter schema migration and createAuditLogMigration create. Add exported_at TIMESTAMPTZ in a migration, then provision again.';
  END IF;
END
$strata_audit_shape$;
`;

function postgresAppRolePrivilegeSql(options: PostgresAppRoleGrants): string {
	const databaseName = assertPostgresApplicationDatabase(
		assertPostgresIdentifier(options.database, 'database name'),
	);

	const database = quoteSqlIdentifier(databaseName);

	const roleName = assertPostgresIdentifier(options.role ?? POSTGRES_APP_ROLE, 'role name');

	const role = quoteSqlIdentifier(roleName);

	if (
		role.includes(GRANTS_BLOCK_TAG) ||
		role.includes(ROLE_BLOCK_TAG) ||
		role.includes(TENANT_SCHEMA_BLOCK_TAG) ||
		role.includes('$strata_runtime_effective$')
	) {
		throw new Error(`Refusing Postgres role name ${JSON.stringify(roleName)}.`);
	}

	const tables = options.rls ? rlsRuntimeTableGrants(options.runtimeGrants) : undefined;

	// RLS: undeclared plain tables keep their own grants. Without RLS the runtime role
	// owns DML on every table, so every table is reset to exactly that.
	const grants = tables
		? postgresRlsAppTableGrants(roleName, tables)
		: `REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM ${role};
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM ${role};
GRANT ${RUNTIME_DML} ON ALL TABLES IN SCHEMA public TO ${role};
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ${RUNTIME_DML} ON TABLES TO ${role};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${role};
${appendOnlyAuditLogSql(role)}`;

	const unisolated = tables ? `\n${postgresTenantSchemaCheck(roleName, options)}` : '';

	// TEMPORARY (granted to PUBLIC by default) lets a pooled runtime session create a temporary
	// table that shadows an unqualified table name for later requests on that connection.
	return `${tables ? '' : AUDIT_LOG_SHAPE_CHECK}GRANT CONNECT ON DATABASE ${database} TO ${role};
REVOKE TEMPORARY ON DATABASE ${database} FROM PUBLIC;
REVOKE TEMPORARY ON DATABASE ${database} FROM ${role};
GRANT USAGE ON SCHEMA public TO ${role};
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM ${role};
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM ${role};
${grants}
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${role};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO ${role};${unisolated}
`;
}

/** Refuse inherited/assumable grants that the direct grant renderer cannot remove. The
 * checks share the renderer's table policy and run in the same atomic batch as the grants.
 */
function postgresRuntimeEffectivePrivilegesSql(options: PostgresAppRoleGrants): string {
	const name = options.role ?? POSTGRES_APP_ROLE;

	const tables = options.rls ? rlsRuntimeTableGrants(options.runtimeGrants) : undefined;

	const checks: string[] = [];

	const noInsert: string[] = [];

	for (const [table, grant] of tables ?? []) {
		const allowed = grant?.privileges.split(', ') ?? [];

		if (!allowed.includes('INSERT') || grant?.forced) {
			noInsert.push(
				`(t.relname = ${quoteSqlLiteral(table)}${allowed.includes('INSERT') ? ' AND NOT (t.relrowsecurity AND t.relforcerowsecurity)' : ''})`,
			);
		}

		const forbidden = RUNTIME_PRIVILEGES.filter((privilege) => !allowed.includes(privilege));

		const unsafeDml = forbidden.map(
			(privilege) =>
				`${privilege === 'DELETE' ? 'has_table_privilege' : 'has_any_column_privilege'}(m.oid, c.oid, '${privilege}')`,
		);

		if (grant?.forced) {
			unsafeDml.push(
				`(NOT (${FORCED_RLS}) AND (${RUNTIME_PRIVILEGES.map(
					(privilege) =>
						`${privilege === 'DELETE' ? 'has_table_privilege' : 'has_any_column_privilege'}(m.oid, c.oid, '${privilege}')`,
				).join(' OR ')}))`,
			);
		}

		if (unsafeDml.length) {
			checks.push(`(c.relname = ${quoteSqlLiteral(table)} AND (${unsafeDml.join(' OR ')}))`);
		}
	}

	if (tables) {
		noInsert.push(`(t.relname NOT IN (${[...tables.keys()].map(quoteSqlLiteral).join(', ')})
            AND (t.relrowsecurity OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = t.oid))
            AND NOT (t.relrowsecurity AND t.relforcerowsecurity))`);

		checks.push(`(c.relname NOT IN (${[...tables.keys()].map(quoteSqlLiteral).join(', ')})
            AND (${TENANT_OWNED}) AND NOT (${FORCED_RLS})
            AND (has_any_column_privilege(m.oid, c.oid, 'SELECT, INSERT, UPDATE')
              OR has_table_privilege(m.oid, c.oid, 'DELETE')))`);
	}

	if (!options.rls) {
		checks.push(`(c.relname = 'audit_log' AND (
            has_table_privilege(m.oid, c.oid, 'UPDATE, DELETE')
            OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
              AND a.attnum > 0 AND NOT a.attisdropped AND a.attname <> 'exported_at'
              AND has_column_privilege(m.oid, c.oid, a.attnum, 'UPDATE'))
          ))`);
	}

	return `DO $strata_runtime_effective$
BEGIN
  IF EXISTS (
    WITH RECURSIVE memberships(oid) AS (
      ${postgresRoleMembershipsSql(`rolname = ${quoteSqlLiteral(name)}`)}
    )
    SELECT 1 FROM memberships m JOIN pg_roles p ON p.oid = m.oid
    WHERE ${POSTGRES_ADMINISTRATIVE_ROLE_SQL} OR p.rolbypassrls
      OR EXISTS (SELECT 1 FROM pg_auth_members a WHERE a.member = m.oid AND a.admin_option)
      OR has_schema_privilege(m.oid, 'public', 'CREATE')
      OR has_database_privilege(m.oid, current_database(), 'TEMPORARY')
      OR EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND (
          (c.relkind IN ('r', 'p', 'v', 'm', 'f') AND (
            has_table_privilege(m.oid, c.oid, 'TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
            OR has_any_column_privilege(m.oid, c.oid, 'REFERENCES')
            OR ${checks.join('\n            OR ')}
          )) OR (c.relkind = 'S' AND (
            has_sequence_privilege(m.oid, c.oid, 'UPDATE')${
							noInsert.length
								? `
            OR (has_sequence_privilege(m.oid, c.oid, 'USAGE, SELECT') AND EXISTS (
              SELECT 1 FROM pg_depend d JOIN pg_class t ON t.oid = d.refobjid
              JOIN pg_namespace tn ON tn.oid = t.relnamespace AND tn.nspname = 'public'
              WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
                AND d.objid = c.oid AND d.deptype IN ('a', 'i')
                AND (${noInsert.join(' OR ')})
            ))`
								: ''
						}
          ))
        )
      )
  ) THEN
    RAISE EXCEPTION 'The configured runtime role has incompatible inherited or PUBLIC privileges; revoke them before provisioning.';
  END IF;
END
$strata_runtime_effective$;`;
}

function postgresAppRoleSql(
	options: PostgresAppRoleGrants & {
		password?: string;
		preserveExistingRole?: boolean;
	},
): string {
	const privileges = postgresAppRolePrivilegeSql(options);

	return `-- Application login role. FORCE RLS applies because this role is NOSUPERUSER and NOBYPASSRLS.
-- Superuser remains for CREATE ROLE / CREATE DATABASE / GRANT / migrate / migrate:fresh DROP.
-- This script is repeatable on an already-existing volume (not only docker-entrypoint-initdb.d).
${POSTGRES_PRIVILEGE_LOCK_SQL};
${postgresAppRoleCreateSql(options)};

${privileges}
${postgresRuntimeEffectivePrivilegesSql(options)}
`;
}

async function grantPostgresAppRolePrivileges(
	sql: PostgresSql,
	options: PostgresAppRoleGrants,
): Promise<void> {
	// A single native SQL batch is atomic, also when composed inside a caller transaction.
	// Grant-only owners can acquire the advisory lock without role-administration privileges.
	const privileges = postgresAppRolePrivilegeSql(options);

	await sql.unsafe(
		`${POSTGRES_PRIVILEGE_LOCK_SQL};\n${privileges}\n${postgresRuntimeEffectivePrivilegesSql(options)}`,
	);
}

async function ensurePostgresAppRole(
	sql: PostgresSql,
	options: PostgresAppRoleGrants & { password?: string; preserveExistingRole?: boolean },
): Promise<void> {
	// One batch keeps the catalog lock through the grants too, including default
	// ACL updates that would otherwise race on concurrent calls in the same database.
	await sql.unsafe(postgresAppRoleSql(options));
}

async function ensurePostgresDatabaseAndAppRole(
	options: Omit<PostgresAdminOptions, 'superuserPassword'> & {
		role?: string;
		/** The runtime role's password; required in production, the development default otherwise. */
		password?: string;
		/** Create a missing app role and keep an existing restricted login's credentials. */
		preserveExistingRole?: boolean;
		rls?: boolean;
		runtimeGrants?: PostgresRuntimeGrants;
		unisolatedTables?: PostgresAppRoleGrants['unisolatedTables'];
		/** A migration will grant table access only after applying and validating its schema. */
		beforeMigration?: boolean;
	},
): Promise<string> {
	const name = assertPostgresApplicationDatabase(postgresDatabaseNameFromUrl(options.runtimeUrl));

	if (options.production && !options.password?.trim()) {
		throw new Error('Set an explicit runtime role password for production/staging provisioning.');
	}

	// Validate the full role/grant declaration before CREATE DATABASE, which cannot roll back
	// with the later application-database batch.
	const grantOptions = {
		database: name,
		role: options.role,
		rls: options.rls,
		runtimeGrants: options.runtimeGrants,
		password: options.password ?? POSTGRES_APP_ROLE_PASSWORD,
		preserveExistingRole: options.preserveExistingRole,
		unisolatedTables: options.unisolatedTables,
	};

	const fullProvisionSql = postgresAppRoleSql(grantOptions);

	const provisionSql = options.beforeMigration
		? `${POSTGRES_PRIVILEGE_LOCK_SQL};\n${postgresAppRoleCreateSql(grantOptions)};`
		: fullProvisionSql;

	const maintenance = await openPostgresMaintenanceConnection(options);

	try {
		if (options.preserveExistingRole) {
			await assertRestrictedRuntimeRole(maintenance, options.role ?? POSTGRES_APP_ROLE);
		}

		const rows = await maintenance.unsafe<{ ok: number }>(
			'SELECT 1 AS ok FROM pg_database WHERE datname = $1',
			[name],
		);

		if (rows.length === 0) {
			await maintenance.unsafe(`CREATE DATABASE ${quoteSqlIdentifier(name, 'database name')}`);
		}
	} finally {
		await closePostgres(maintenance);
	}

	const admin = await openPostgresAdminConnection(options);

	try {
		await admin.unsafe(provisionSql);
	} finally {
		await closePostgres(admin);
	}

	return options.runtimeUrl;
}

async function dropPostgresTablesAsAdmin(
	tables: readonly string[],
	options: PostgresAdminOptions,
): Promise<void> {
	const quotedTables = tables.map((table) => quoteSqlIdentifier(table, 'table name'));

	const sql = await openPostgresAdminConnection(options);

	try {
		for (const table of quotedTables) {
			await sql.unsafe(`DROP TABLE IF EXISTS ${table} CASCADE`);
		}
	} finally {
		await closePostgres(sql);
	}
}

const POSTGRES_RUNTIME_ROLE_SQL = `SELECT current_user AS rolname, r.rolsuper, r.rolbypassrls,
 EXISTS (SELECT 1 FROM pg_class c WHERE c.relrowsecurity AND pg_has_role(r.oid,c.relowner,'MEMBER')) AS owns_rls_tables,
 EXISTS (SELECT 1 FROM pg_roles b WHERE (b.rolsuper OR b.rolbypassrls)
   AND b.oid <> r.oid AND pg_has_role(r.oid,b.oid,'MEMBER')) AS has_privileged_membership,
 has_database_privilege(r.oid, current_database(), 'TEMPORARY') AS can_create_temp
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

/**
 * Defence-in-depth findings that do not bypass RLS on their own, reported at startup without
 * refusing it. TEMPORARY lets a runtime session create a temporary table that shadows an
 * unqualified table for later requests on the same pooled connection.
 */
function postgresRoleWarnings(role: LivePostgresRole, source = 'DATABASE_URL'): string[] {
	return role.can_create_temp === true
		? [
				`${source} role ${role.rolname} can create temporary tables in this database (TEMPORARY, usually through PUBLIC). Run the migrations, which revoke it, or REVOKE TEMPORARY ON DATABASE from PUBLIC and the role.`,
			]
		: [];
}

export type {
	ConnectPostgres,
	LivePostgresRole,
	PostgresAdminOptions,
	PostgresRuntimeGrants,
	PostgresRuntimePrivilege,
	PostgresRuntimeTableGrant,
	PostgresSql,
};
export {
	assertPostgresApplicationDatabase,
	assertPostgresIdentifier,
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
	POSTGRES_RLS_FRAMEWORK_TABLES,
	POSTGRES_SUPERUSER_PASSWORD,
	POSTGRES_SYSTEM_DATABASES,
	postgresAdminUrls,
	postgresAppRoleCreateSql,
	postgresAppRoleSql,
	postgresDatabaseNameFromUrl,
	postgresRoleWarnings,
	postgresTenantSchemaProblemsSql,
	postgresUrlUsername,
	quoteSqlIdentifier,
	quoteSqlLiteral,
	resolvePostgresAdminUrl,
	POSTGRES_ADMINISTRATIVE_ROLE_SQL,
};
