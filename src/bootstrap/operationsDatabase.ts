import { createBunSqlPool } from '@getstrata/core/database/bunSql';
import type { DatabaseConnectionOptions } from '@getstrata/core/database/session';

type Environment = Readonly<Record<string, string | undefined>>;

type ConnectionIdentity = Readonly<{
	target: string;
	role: string;
	database: string;
}>;

function connectionIdentity(raw: string): ConnectionIdentity {
	try {
		const url = new URL(raw);

		const role = decodeURIComponent(url.username);

		const database = decodeURIComponent(url.pathname.slice(1));

		const port = url.port || '5432';

		if (
			!['postgres:', 'postgresql:'].includes(url.protocol) ||
			!url.hostname ||
			!database ||
			!role.trim() ||
			!/^\d+$/.test(port) ||
			Number(port) < 1 ||
			Number(port) > 65_535 ||
			url.hash ||
			[...url.searchParams.keys()].some((key) =>
				[
					'host',
					'hostaddr',
					'port',
					'database',
					'dbname',
					'user',
					'username',
					'service',
					'options',
				].includes(key.toLowerCase()),
			)
		) {
			throw new TypeError('Invalid connection identity.');
		}

		return {
			target: JSON.stringify([url.hostname.toLowerCase(), Number(port), database]),
			role,
			database,
		};
	} catch {
		throw new TypeError(
			'Operations database configuration requires explicit PostgreSQL URLs with a host, database and login role, without connection identity overrides.',
		);
	}
}

/** RLS requires an isolated login; none cannot select one. */
export function resolveOperationsDatabase(
	env: Environment,
	main: DatabaseConnectionOptions,
	tenancy?: 'rls',
): DatabaseConnectionOptions;

export function resolveOperationsDatabase(
	env: Environment,
	main: DatabaseConnectionOptions,
	tenancy: 'none' | 'rls',
): DatabaseConnectionOptions | undefined;

export function resolveOperationsDatabase(
	env: Environment,
	main: DatabaseConnectionOptions,
	tenancy: 'none' | 'rls' = 'rls',
): DatabaseConnectionOptions | undefined {
	if (!['none', 'rls'].includes(tenancy)) {
		throw new TypeError('Application tenancy must be none or rls.');
	}

	const url = env.OPERATIONS_DATABASE_URL?.trim();

	if (tenancy !== 'rls') {
		if (url) {
			throw new TypeError('OPERATIONS_DATABASE_URL is only supported by RLS applications.');
		}

		return undefined;
	}

	if (!url) {
		throw new TypeError('RLS applications require an explicit OPERATIONS_DATABASE_URL.');
	}

	if (main.driver !== 'pgsql') {
		throw new TypeError('Operations database configuration requires the pgsql driver.');
	}

	const runtime = connectionIdentity(main.url);

	const operations = connectionIdentity(url);

	if (runtime.target !== operations.target) {
		throw new TypeError(
			'OPERATIONS_DATABASE_URL must target the same PostgreSQL host, port and database as the runtime connection.',
		);
	}

	if (runtime.role === operations.role) {
		throw new TypeError('OPERATIONS_DATABASE_URL must use a distinct PostgreSQL login role.');
	}

	return Object.freeze({ ...main, url });
}

type OperationsRole = Readonly<{
	login_role: string;
	database_name: string;
	runtime_isolated: boolean;
	bypass_rls: boolean;
	administrative: boolean;
	role_admin: boolean;
	session_role: boolean;
}>;

type OperationsSql = {
	unsafe(query: string, params?: readonly unknown[]): Promise<readonly OperationsRole[]>;
	close(): Promise<void> | void;
};

type ConnectOperationsDatabase = (options: DatabaseConnectionOptions) => OperationsSql;

function connectOperationsDatabase(options: DatabaseConnectionOptions): OperationsSql {
	return createBunSqlPool({
		url: options.url,
		max: 1,
		connectionTimeout: options.connectionTimeout ?? 10,
	});
}

const OPERATIONS_ROLE_SQL = `WITH RECURSIVE memberships(oid) AS (
	SELECT oid FROM pg_roles WHERE rolname = session_user
	UNION
	SELECT m.roleid FROM pg_auth_members m JOIN memberships r ON r.oid = m.member
), runtime_memberships(oid) AS (
	SELECT oid FROM pg_roles WHERE rolname::text = $1::text
	UNION
	SELECT m.roleid FROM pg_auth_members m JOIN runtime_memberships r ON r.oid = m.member
)
SELECT session_user AS login_role, current_database() AS database_name,
	r.rolbypassrls AS bypass_rls, current_user = session_user AS session_role,
	EXISTS (
		SELECT 1 FROM memberships m JOIN pg_roles p ON p.oid = m.oid
		WHERE p.rolsuper OR p.rolcreatedb OR p.rolcreaterole OR p.rolreplication
			OR p.rolname IN ('pg_execute_server_program', 'pg_read_server_files',
				'pg_write_server_files', 'pg_signal_backend', 'pg_checkpoint',
				'pg_create_subscription', 'pg_use_reserved_connections', 'pg_maintain')
			OR p.oid = (SELECT datdba FROM pg_database WHERE datname = current_database())
			OR EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspowner = p.oid)
			OR EXISTS (SELECT 1 FROM pg_class c WHERE c.relowner = p.oid)
	) AS administrative,
	EXISTS (
		SELECT 1 FROM pg_auth_members m JOIN memberships r ON r.oid = m.member
		WHERE m.admin_option
	) AS role_admin,
	($1::text IS NULL OR (
		EXISTS (SELECT 1 FROM runtime_memberships)
		AND NOT EXISTS (
			SELECT 1 FROM runtime_memberships m JOIN pg_roles p ON p.oid = m.oid
			WHERE p.rolname::text <> $1::text
				AND (p.rolsuper OR p.rolbypassrls OR p.rolcreaterole)
		)
	)) AS runtime_isolated
FROM pg_roles r WHERE r.rolname = session_user`;

/** Check the connected role, including privileges reachable through SET ROLE. */
export async function assertOperationsDatabase(
	options: DatabaseConnectionOptions,
	connect: ConnectOperationsDatabase = connectOperationsDatabase,
	main?: DatabaseConnectionOptions,
): Promise<void> {
	if (options.driver !== 'pgsql') {
		throw new TypeError('Operations database configuration requires the pgsql driver.');
	}

	const expected = connectionIdentity(options.url);

	if (main) {
		resolveOperationsDatabase({ OPERATIONS_DATABASE_URL: options.url }, main);
	}

	const runtime = main ? connectionIdentity(main.url) : undefined;

	let sql: OperationsSql | undefined;

	let failed = false;

	let actual: string | undefined;

	try {
		sql = connect(options);

		const [role] = await sql.unsafe(OPERATIONS_ROLE_SQL, [runtime?.role ?? null]);

		actual = typeof role?.login_role === 'string' ? role.login_role : undefined;

		if (
			role?.login_role !== expected.role ||
			role.database_name !== expected.database ||
			(runtime !== undefined && role.runtime_isolated !== true) ||
			role.bypass_rls !== true ||
			role.administrative !== false ||
			role.role_admin !== false ||
			role.session_role !== true
		) {
			throw new Error(
				'Operations database requires a BYPASSRLS login role without administrative or role-management rights.',
			);
		}
	} catch {
		failed = true;
	}

	if (sql) {
		try {
			await sql.close();
		} catch {
			throw new Error(
				'Operations database validation could not close its connection. ' +
					`Configured login: ${JSON.stringify(expected.role)}.`,
			);
		}
	}

	if (failed) {
		throw new Error(
			'Operations database validation failed for OPERATIONS_DATABASE_URL login ' +
				JSON.stringify(expected.role) +
				(actual === undefined ? '.' : ` (connected as ${JSON.stringify(actual)}).`) +
				' Configure a BYPASSRLS login role without administrative or role-management rights.',
		);
	}
}
