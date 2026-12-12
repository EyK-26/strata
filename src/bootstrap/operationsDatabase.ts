import type { DatabaseConnectionOptions } from '@getstrata/core/database/session';
import { SQL } from 'bun';

type Environment = Readonly<Record<string, string | undefined>>;

type ConnectionIdentity = Readonly<{
	target: string;
	role: string;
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

		return { target: JSON.stringify([url.hostname.toLowerCase(), Number(port), database]), role };
	} catch {
		throw new TypeError(
			'Operations database configuration requires explicit PostgreSQL URLs with a host, database and login role, without connection identity overrides.',
		);
	}
}

/** Operations credentials are explicit and target the application's existing database. */
export function resolveOperationsDatabase(
	env: Environment,
	main: DatabaseConnectionOptions,
): DatabaseConnectionOptions | undefined {
	const url = env.OPERATIONS_DATABASE_URL?.trim();

	if (!url) {
		return undefined;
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
	bypass_rls: boolean;
	administrative: boolean;
	role_admin: boolean;
	session_role: boolean;
}>;

type OperationsSql = {
	unsafe(query: string): Promise<readonly OperationsRole[]>;
	close(): Promise<void> | void;
};

type ConnectOperationsDatabase = (options: DatabaseConnectionOptions) => OperationsSql;

function connectOperationsDatabase(options: DatabaseConnectionOptions): OperationsSql {
	return new SQL({
		url: options.url,
		max: 1,
		connectionTimeout: options.connectionTimeout ?? 10,
	});
}

const OPERATIONS_ROLE_SQL = `WITH RECURSIVE memberships(oid) AS (
	SELECT oid FROM pg_roles WHERE rolname = session_user
	UNION
	SELECT m.roleid FROM pg_auth_members m JOIN memberships r ON r.oid = m.member
)
SELECT r.rolbypassrls AS bypass_rls, current_user = session_user AS session_role,
	EXISTS (
		SELECT 1 FROM memberships m JOIN pg_roles p ON p.oid = m.oid
		WHERE p.rolsuper OR p.rolcreatedb OR p.rolcreaterole OR p.rolreplication
			OR p.rolname IN ('pg_execute_server_program', 'pg_read_server_files',
				'pg_write_server_files', 'pg_signal_backend', 'pg_checkpoint',
				'pg_create_subscription', 'pg_use_reserved_connections', 'pg_maintain')
			OR p.oid = (SELECT datdba FROM pg_database WHERE datname = current_database())
	) AS administrative,
	EXISTS (
		SELECT 1 FROM pg_auth_members m JOIN memberships r ON r.oid = m.member
		WHERE m.admin_option
	) AS role_admin
FROM pg_roles r WHERE r.rolname = session_user`;

/** Check the connected role, including privileges reachable through SET ROLE. */
export async function assertOperationsDatabase(
	options: DatabaseConnectionOptions,
	connect: ConnectOperationsDatabase = connectOperationsDatabase,
): Promise<void> {
	if (options.driver !== 'pgsql') {
		throw new TypeError('Operations database configuration requires the pgsql driver.');
	}

	connectionIdentity(options.url);

	let sql: OperationsSql | undefined;

	let failed = false;

	try {
		sql = connect(options);

		const [role] = await sql.unsafe(OPERATIONS_ROLE_SQL);

		if (
			role?.bypass_rls !== true ||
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
			throw new Error('Operations database validation could not close its connection.');
		}
	}

	if (failed) {
		throw new Error(
			'Operations database validation failed. Configure a BYPASSRLS login role without administrative or role-management rights.',
		);
	}
}
