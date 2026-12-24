import { createBunSqlPool } from '@getstrata/core/database/bunSql';
import type { DatabaseConnectionOptions } from '@getstrata/core/database/session';
import { POSTGRES_ADMINISTRATIVE_ROLE_SQL } from '@getstrata/core/tenant/enableTenantRls';

type Environment = Readonly<Record<string, string | undefined>>;

type ConnectionIdentity = Readonly<{
	target: string;
	host: string;
	port: number;
	role: string;
	database: string;
}>;

export function connectionIdentity(
	raw: string,
	setting = 'Operations database configuration',
): ConnectionIdentity {
	try {
		const input = raw.trim();

		const url = new URL(input);

		const role = decodeURIComponent(url.username);

		const database = decodeURIComponent(url.pathname.slice(1));

		const port = url.port || '5432';

		if (
			!/^postgres(?:ql)?:\/\//i.test(input) ||
			!url.hostname ||
			!database ||
			!role.trim() ||
			database.includes('\0') ||
			role.includes('\0') ||
			Buffer.byteLength(database) > 63 ||
			Buffer.byteLength(role) > 63 ||
			decodeURIComponent(url.password).includes('\0') ||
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
					'path',
				].includes(key.toLowerCase()),
			)
		) {
			throw new TypeError('Invalid connection identity.');
		}

		const host = url.hostname.toLowerCase();

		return {
			target: JSON.stringify([host, Number(port), database]),
			host,
			port: Number(port),
			role,
			database,
		};
	} catch {
		throw new TypeError(
			`${setting} requires explicit PostgreSQL URLs with a host, database and login role, without connection identity overrides.`,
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
	tenant_exists: boolean;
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

export function operationsTenantAccessSql(activeOnly: boolean): string {
	return `SELECT id, slug FROM public.tenant${activeOnly ? " WHERE status = 'active'" : ''} LIMIT 0`;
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
		SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = 'public' AND c.relname = 'tenant'
	) AS tenant_exists,
	EXISTS (
		SELECT 1 FROM memberships m JOIN pg_roles p ON p.oid = m.oid
		WHERE ${POSTGRES_ADMINISTRATIVE_ROLE_SQL}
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
	activeTenantsOnly = false,
): Promise<void> {
	const expected = connectionIdentity(options.url);

	if (main) {
		resolveOperationsDatabase({ OPERATIONS_DATABASE_URL: options.url }, main);
	}

	const runtime = main ? connectionIdentity(main.url) : undefined;

	let sql: OperationsSql | undefined;

	let failure: Error | undefined;

	try {
		sql = connect(options);

		const [role] = await sql.unsafe(OPERATIONS_ROLE_SQL, [runtime?.role ?? null]);

		const problems = operationsRoleProblems(role, expected, runtime?.role);

		if (problems.length === 0 && role?.tenant_exists) {
			try {
				await sql.unsafe(operationsTenantAccessSql(activeTenantsOnly));
			} catch (error) {
				problems.push(
					`the login cannot read public.tenant${failureCode(error)}. Check the PostgreSQL provisioning guide for the required operations grants`,
				);
			}
		}

		if (problems.length) {
			const actual = typeof role?.login_role === 'string' ? role.login_role : undefined;

			failure = bootRefusal(
				`Operations database validation failed for OPERATIONS_DATABASE_URL login ${JSON.stringify(expected.role)}` +
					(actual === undefined || actual === expected.role
						? ''
						: ` (connected as ${JSON.stringify(actual)})`) +
					`: ${problems.join('; ')}.`,
			);
		}
	} catch (cause) {
		// The cause keeps the driver's report (shown with --verbose); the message carries only
		// its code, never driver text that could echo a connection string.
		failure = bootRefusal(
			`Operations database validation could not connect or query as OPERATIONS_DATABASE_URL login ${JSON.stringify(expected.role)}${failureCode(cause)}. ` +
				'Check that the URL reaches the database (host, port, TLS mode, password) and that the login may connect.',
			{ cause },
		);
	}

	if (sql) {
		try {
			await sql.close();
		} catch {
			throw bootRefusal(
				'Operations database validation could not close its connection. ' +
					`Configured login: ${JSON.stringify(expected.role)}.`,
			);
		}
	}

	if (failure) {
		throw failure;
	}
}

/** A boot refusal words what to fix itself; the code marks it for the CLI. */
function bootRefusal(message: string, options?: ErrorOptions): Error {
	return Object.assign(new Error(message, options), { code: 'STRATA_BOOT_REFUSAL' });
}

/** A driver failure's code and SQLSTATE: identifiers of the failure class, never its text. */
function failureCode(error: unknown): string {
	if (typeof error !== 'object' || error === null) {
		return '';
	}

	const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;

	const sqlState = Object.getOwnPropertyDescriptor(error, 'errno')?.value;

	const parts = [
		typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : undefined,
		typeof sqlState === 'string' && /^[0-9A-Z]{5}$/.test(sqlState)
			? `SQLSTATE ${sqlState}`
			: undefined,
	].filter(Boolean);

	return parts.length ? ` (${parts.join(', ')})` : '';
}

/** Every reason the live role is refused, each naming the role it concerns. */
function operationsRoleProblems(
	role: OperationsRole | undefined,
	expected: ConnectionIdentity,
	runtimeRole: string | undefined,
): string[] {
	if (!role) {
		return ['the connected login has no pg_roles entry'];
	}

	const problems: string[] = [];

	if (role.login_role !== expected.role) {
		problems.push('the connection does not run as the configured login');
	}

	if (role.database_name !== expected.database) {
		problems.push(
			`the connection uses database ${JSON.stringify(role.database_name)}, not ${JSON.stringify(expected.database)}`,
		);
	}

	if (role.bypass_rls !== true) {
		problems.push('the login lacks BYPASSRLS');
	}

	if (role.administrative !== false) {
		problems.push(
			'the login is or can assume a superuser, CREATEDB, CREATEROLE or REPLICATION role, a privileged predefined role, or the owner of the database, a schema or a table',
		);
	}

	if (role.role_admin !== false) {
		problems.push('the login holds ADMIN OPTION on a role membership');
	}

	if (role.session_role !== true) {
		problems.push('current_user differs from the login (SET ROLE or a role setting is active)');
	}

	if (runtimeRole !== undefined && role.runtime_isolated !== true) {
		problems.push(
			`the runtime role ${JSON.stringify(runtimeRole)} does not exist or can assume another SUPERUSER, BYPASSRLS or CREATEROLE role; revoke that membership from the runtime role`,
		);
	}

	return problems;
}
