import { createBunSqlPool } from '#core/database/postgresNative';
import { isProductionEnv } from '#core/runtime/appEnv';
import { quoteSqlIdentifier, quoteSqlLiteral } from '#core/workspace/enableWorkspaceRls';

import { connectionIdentity } from './operationsDatabase';

type Sql = { unsafe<T>(text: string, params?: readonly unknown[]): Promise<T[]> };

interface LocalOperationsRole {
	readonly database: string;
	readonly role: string;
	readonly password: string;
	readonly url: string;
	/** Create the login only; `withMigrationDatabase` grants after the migrations. */
	readonly beforeMigration?: boolean;
}

/** Any PostgreSQL identifier up to 63 bytes; it is always quoted where it is used. */
function identifier(value: string): string {
	try {
		quoteSqlIdentifier(value);
	} catch {
		throw new TypeError('Invalid local operations database or role identifier.');
	}

	if (value.includes('$strata_operations$')) {
		throw new TypeError('Invalid local operations database or role identifier.');
	}

	return value;
}

function literal(value: string): string {
	if (value.includes('\0')) {
		throw new TypeError('Invalid local operations password.');
	}

	// Escape dollar signs inside the enclosing PostgreSQL anonymous block.
	const quoted = value.replaceAll('\\', '\\\\').replaceAll("'", "''").replaceAll('$', '\\044');

	return `E'${quoted}'`;
}

/** Credentials are supplied separately; neither migration nor runtime credentials are reused. */
function resolveLocalOperationsRole(options: {
	runtimeUrl: string;
	operationsUrl?: string;
	beforeMigration?: boolean;
	migrationUrl?: string;
}): LocalOperationsRole {
	if (!options.migrationUrl?.trim()) {
		throw new TypeError(
			'Local operations provisioning requires an explicit MIGRATION_DATABASE_URL.',
		);
	}

	let runtime: URL, operations: URL, migration: URL | undefined;

	try {
		runtime = new URL(options.runtimeUrl);
		operations = new URL(options.operationsUrl ?? '');
		migration = options.migrationUrl ? new URL(options.migrationUrl) : undefined;
	} catch {
		throw new TypeError(
			'Local operations provisioning requires an explicit OPERATIONS_DATABASE_URL.',
		);
	}

	const local = (url: URL) =>
		['postgres:', 'postgresql:'].includes(url.protocol) &&
		['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase()) &&
		url.search === '' &&
		url.hash === '';

	const sameServer = (url: URL) =>
		url.hostname.toLowerCase() === runtime.hostname.toLowerCase() &&
		Number(url.port || '5432') === Number(runtime.port || '5432');

	if (
		!local(runtime) ||
		!local(operations) ||
		connectionIdentity(operations.href, 'OPERATIONS_DATABASE_URL').target !==
			connectionIdentity(runtime.href, 'DATABASE_URL').target ||
		(migration !== undefined && (!local(migration) || !sameServer(migration)))
	) {
		throw new TypeError(
			'Local operations provisioning requires the same loopback PostgreSQL database.',
		);
	}

	const role = identifier(decodeURIComponent(operations.username));

	const password = decodeURIComponent(operations.password);

	if (
		!password.trim() ||
		role === decodeURIComponent(runtime.username) ||
		role === (migration ? decodeURIComponent(migration.username) : 'postgres') ||
		role === 'postgres'
	) {
		throw new TypeError('OPERATIONS_DATABASE_URL requires its own login role and password.');
	}

	return Object.freeze({
		database: identifier(decodeURIComponent(operations.pathname.slice(1))),
		role,
		password,
		url: operations.href,
		...(options.beforeMigration ? { beforeMigration: true } : {}),
	});
}

/** Local initialization only: an existing account is validated, never promoted to BYPASSRLS. */
function postgresOperationsRoleSql(options: {
	database: string;
	role: string;
	password: string;
	beforeMigration?: boolean;
}): string {
	const database = quoteSqlIdentifier(identifier(options.database));

	const roleName = identifier(options.role);

	const role = quoteSqlIdentifier(roleName);

	const name = quoteSqlLiteral(roleName);

	if (!options.password.trim()) {
		throw new TypeError('A dedicated local operations password is required.');
	}

	// Before the migrations, provisioning only creates and authenticates the login. The grants
	// need the schema that the migrations leave.
	const grants = options.beforeMigration
		? ''
		: `REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM ${role};
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role};
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM ${role};
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role};
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM ${role};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role};
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM ${role};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${role};
`;

	return `SELECT pg_advisory_xact_lock(hashtext('strata:postgres-privileges'), hashtext(current_database()));
DO $strata_operations$
DECLARE
  selected pg_roles%ROWTYPE;
BEGIN
  LOCK TABLE pg_catalog.pg_authid IN SHARE ROW EXCLUSIVE MODE;
  SELECT * INTO selected FROM pg_roles WHERE rolname = ${name};
  IF FOUND THEN
    IF selected.rolsuper OR NOT selected.rolbypassrls OR selected.rolcreatedb
      OR selected.rolcreaterole OR selected.rolreplication OR selected.rolinherit OR NOT selected.rolcanlogin
      OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = selected.oid OR roleid = selected.oid)
      OR EXISTS (SELECT 1 FROM pg_database WHERE datdba = selected.oid)
      OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspowner = selected.oid)
      OR EXISTS (SELECT 1 FROM pg_class WHERE relowner = selected.oid)
    THEN
      RAISE EXCEPTION 'Existing local operations role has unsafe attributes, memberships or ownership.';
    END IF;
  ELSE
    CREATE ROLE ${role} LOGIN PASSWORD ${literal(options.password)}
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT BYPASSRLS;
  END IF;
END
$strata_operations$;
REVOKE ALL PRIVILEGES ON DATABASE ${database} FROM ${role};
GRANT CONNECT ON DATABASE ${database} TO ${role};
REVOKE ALL PRIVILEGES ON SCHEMA public FROM ${role};
GRANT USAGE ON SCHEMA public TO ${role};
${grants}DO $strata_operations$
BEGIN
  IF has_schema_privilege(${name}, 'public', 'CREATE')
    OR has_database_privilege(${name}, current_database(), 'CREATE')
    OR has_table_privilege(${name}, 'pg_catalog.pg_authid', 'UPDATE')
  THEN
    RAISE EXCEPTION 'Local operations role must not have schema, database or role administration privileges.';
  END IF;
END
$strata_operations$;
`;
}

async function ensureLocalPostgresOperationsRole(
	sql: Sql,
	options: LocalOperationsRole,
	environment: Readonly<Record<string, string | undefined>>,
): Promise<void> {
	if (isProductionEnv(environment)) {
		throw new Error('Production and staging operations roles must be provisioned externally.');
	}

	await sql.unsafe(postgresOperationsRoleSql(options));
	const probe = createBunSqlPool({ url: options.url, max: 1, connectionTimeout: 5 });

	try {
		const [role] = await probe.unsafe<Array<{ name: string; database: string; safe: boolean }>>(
			`SELECT current_user AS name,current_database() AS database, NOT rolsuper AND rolbypassrls AND NOT rolcreatedb
        AND NOT rolcreaterole AND NOT rolreplication AND NOT rolinherit AND rolcanlogin AS safe
      FROM pg_roles WHERE rolname = current_user`,
		);

		if (role?.name !== options.role || role.database !== options.database || role.safe !== true) {
			throw new Error(
				'OPERATIONS_DATABASE_URL did not authenticate the dedicated operations role.',
			);
		}
	} finally {
		await probe.close();
	}
}

export type { LocalOperationsRole };
export { ensureLocalPostgresOperationsRole, postgresOperationsRoleSql, resolveLocalOperationsRole };
