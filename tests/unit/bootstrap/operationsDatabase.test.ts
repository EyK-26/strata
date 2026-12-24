import { describe, expect, test } from 'bun:test';

import {
	assertOperationsDatabase,
	resolveOperationsDatabase,
} from '../../../src/bootstrap/operationsDatabase.ts';
import type { DatabaseConnectionOptions } from '../../../src/core/database/session.ts';

const main: DatabaseConnectionOptions = Object.freeze({
	url: 'postgres://runtime:runtime-secret@localhost/app',
	max: 7,
	idleTimeout: 11,
	maxLifetime: 13,
	connectionTimeout: 17,
	poolTimeout: 19,
});

const url = 'postgresql://operations:operations-secret@localhost:5432/app?sslmode=require';

describe('operations database configuration', () => {
	test('requires explicit operations credentials and snapshots the runtime pool options', () => {
		for (const value of [undefined, '', '  ']) {
			expect(() =>
				resolveOperationsDatabase(
					{
						OPERATIONS_DATABASE_URL: value,
						MIGRATION_DATABASE_URL: url,
					},
					main,
				),
			).toThrow('require an explicit OPERATIONS_DATABASE_URL');
		}

		const env = { OPERATIONS_DATABASE_URL: `  ${url}  ` };

		const result = resolveOperationsDatabase(env, main);

		expect(result).toEqual({ ...main, url });
		expect(Object.isFrozen(result)).toBe(true);
		env.OPERATIONS_DATABASE_URL = 'changed';
		expect(result?.url).toBe(url);
		expect(main.url).toBe('postgres://runtime:runtime-secret@localhost/app');
	});

	test('non-RLS configuration cannot select an operations login', () => {
		for (const tenancy of ['none'] as const) {
			expect(resolveOperationsDatabase({}, main, tenancy)).toBeUndefined();
			expect(() =>
				resolveOperationsDatabase({ OPERATIONS_DATABASE_URL: url }, main, tenancy),
			).toThrow('only supported by RLS');
		}
	});

	test('an unknown tenancy cannot acquire or omit an operations login', () => {
		for (const env of [{}, { OPERATIONS_DATABASE_URL: url }]) {
			expect(() => resolveOperationsDatabase(env, main, 'column' as never)).toThrow(
				'tenancy must be none or rls',
			);
		}
	});

	test('normalizes scheme, host, default port and escaped role/database identity', () => {
		expect(
			resolveOperationsDatabase(
				{
					OPERATIONS_DATABASE_URL: 'postgresql://ops:secret@LOCALHOST:5432/a%70p',
				},
				main,
			)?.url,
		).toBe('postgresql://ops:secret@LOCALHOST:5432/a%70p');
		expect(() =>
			resolveOperationsDatabase(
				{
					OPERATIONS_DATABASE_URL: 'postgres://runtime:runtime-secret@localhost/app',
				},
				main,
			),
		).toThrow('distinct');
	});

	test('rejects mismatched targets and invalid identities without exposing credentials', () => {
		const invalid = [
			'not a URL',
			'sqlite://operations:operations-secret@localhost/app',
			'postgres://operations:operations-secret@elsewhere/app',
			'postgres://operations:operations-secret@localhost:5433/app',
			'postgres://operations:operations-secret@localhost/other',
			'postgres://operations:operations-secret@localhost/',
			'postgres://localhost/app',
			'postgres://%20:operations-secret@localhost/app',
			'postgres://%zz:operations-secret@localhost/app',
			'postgres://operations:operations-secret@/app',
			'postgres://operations:operations-secret@localhost:0/app',
			'postgres://operations:operations-secret@localhost:65536/app',
			'postgres://operations:operations-secret@localhost/app#fragment',
			...[
				'host',
				'hostaddr',
				'port',
				'database',
				'dbname',
				'user',
				'username',
				'service',
				'options',
			].map((key) => `postgres://operations:operations-secret@localhost/app?${key}=other`),
		];

		for (const value of invalid) {
			let failure: unknown;

			try {
				resolveOperationsDatabase({ OPERATIONS_DATABASE_URL: value }, main);
			} catch (error) {
				failure = error;
			}
			expect(failure).toBeInstanceOf(TypeError);
			expect(String(failure)).not.toContain('operations-secret');
			expect(String(failure)).not.toContain('runtime-secret');
		}

		expect(() =>
			resolveOperationsDatabase(
				{ OPERATIONS_DATABASE_URL: url },
				{
					...main,
					url: 'postgres://runtime:runtime-secret@localhost/app?host=other',
				},
			),
		).toThrow(TypeError);
		// A runtime connection to another engine is refused like any non-PostgreSQL URL.
		expect(() =>
			resolveOperationsDatabase(
				{ OPERATIONS_DATABASE_URL: url },
				{ ...main, url: 'mysql://runtime:runtime-secret@localhost/app' },
			),
		).toThrow(TypeError);
	});
});

describe('operations database live role guard', () => {
	const options: DatabaseConnectionOptions = { ...main, url };

	const allowed = {
		login_role: 'operations',
		database_name: 'app',
		runtime_isolated: true,
		bypass_rls: true,
		administrative: false,
		role_admin: false,
		session_role: true,
		tenant_exists: false,
	};

	test('checks the live session and closes the dedicated connection', async () => {
		let closed = 0;

		let query = '';

		let parameters: readonly unknown[] | undefined;

		await assertOperationsDatabase(
			options,
			(received) => {
				expect(received).toBe(options);

				return {
					async unsafe(sql, params) {
						query = sql;
						parameters = params;

						return [allowed];
					},
					async close() {
						closed++;
					},
				};
			},
			main,
		);
		expect(parameters).toEqual(['runtime']);
		expect(query).toContain('session_user');
		expect(query).toContain('pg_auth_members');
		expect(query).toContain('admin_option');
		expect(closed).toBe(1);
	});

	test('fails closed for missing, unsafe or malformed live roles and always closes', async () => {
		const prefix =
			'Operations database validation failed for OPERATIONS_DATABASE_URL login "operations"';

		for (const [rows, reason] of [
			[[], `${prefix}: the connected login has no pg_roles entry.`],
			[
				[{ ...allowed, login_role: 'other' }],
				`${prefix} (connected as "other"): the connection does not run as the configured login.`,
			],
			[
				[{ ...allowed, database_name: 'other' }],
				`${prefix}: the connection uses database "other", not "app".`,
			],
			[
				[{ ...allowed, runtime_isolated: false }],
				`${prefix}: the runtime role "runtime" does not exist or can assume another SUPERUSER, BYPASSRLS or CREATEROLE role; revoke that membership from the runtime role.`,
			],
			[[{ ...allowed, bypass_rls: false }], `${prefix}: the login lacks BYPASSRLS.`],
			[
				[{ ...allowed, administrative: true }],
				`${prefix}: the login is or can assume a superuser, CREATEDB, CREATEROLE or REPLICATION role, a privileged predefined role, or the owner of the database, a schema or a table.`,
			],
			[
				[{ ...allowed, role_admin: true }],
				`${prefix}: the login holds ADMIN OPTION on a role membership.`,
			],
			[
				[{ ...allowed, session_role: false }],
				`${prefix}: current_user differs from the login (SET ROLE or a role setting is active).`,
			],
			[
				[{ ...allowed, bypass_rls: false, role_admin: true }],
				`${prefix}: the login lacks BYPASSRLS; the login holds ADMIN OPTION on a role membership.`,
			],
		] as const) {
			let closed = 0;

			await expect(
				assertOperationsDatabase(
					options,
					() => ({
						async unsafe() {
							return rows;
						},
						close() {
							closed++;
						},
					}),
					main,
				),
			).rejects.toThrow(reason);
			expect(closed).toBe(1);
		}
	});

	test('does not expose constructor, query or cleanup error details', async () => {
		const secret = new Error('postgres://admin:private-password@private-host/private-db');

		const failure = {
			message:
				'Operations database validation could not connect or query as OPERATIONS_DATABASE_URL login "operations". ' +
				'Check that the URL reaches the database (host, port, TLS mode, password) and that the login may connect.',
			// The driver's own report stays available to --verbose, outside the message.
			cause: secret,
		};

		const cleanupFailure = {
			message:
				'Operations database validation could not close its connection. ' +
				'Configured login: "operations".',
		};

		await expect(
			assertOperationsDatabase(options, () => {
				throw secret;
			}),
		).rejects.toMatchObject(failure);

		let closed = 0;

		await expect(
			assertOperationsDatabase(options, () => ({
				async unsafe() {
					throw secret;
				},
				close() {
					closed++;
				},
			})),
		).rejects.toMatchObject(failure);
		expect(closed).toBe(1);

		await expect(
			assertOperationsDatabase(options, () => ({
				async unsafe() {
					return [allowed];
				},
				async close() {
					throw secret;
				},
			})),
		).rejects.toMatchObject(cleanupFailure);

		await expect(
			assertOperationsDatabase(options, () => ({
				async unsafe() {
					throw secret;
				},
				async close() {
					throw secret;
				},
			})),
		).rejects.toMatchObject(cleanupFailure);
	});

	test('a connection failure names its driver code and SQLSTATE and keeps the cause', async () => {
		const refused = Object.assign(
			new Error('password authentication failed for postgres://operations:private@db/app'),
			{ code: 'ERR_POSTGRES_SERVER_ERROR', errno: '28P01' },
		);

		for (const [thrown, code] of [
			[refused, ' (ERR_POSTGRES_SERVER_ERROR, SQLSTATE 28P01)'],
			[
				Object.assign(new Error('closed'), { code: 'ERR_POSTGRES_CONNECTION_CLOSED' }),
				' (ERR_POSTGRES_CONNECTION_CLOSED)',
			],
			[Object.assign(new Error('odd'), { code: 'not a code', errno: 28 }), ''],
			['a string', ''],
		] as const) {
			const failure = await assertOperationsDatabase(options, () => ({
				async unsafe() {
					throw thrown;
				},
				close() {},
			})).catch((error: unknown) => error);

			if (!(failure instanceof Error)) {
				throw new Error('The validation must fail.');
			}

			expect(failure.message).toStartWith(
				`Operations database validation could not connect or query as OPERATIONS_DATABASE_URL login "operations"${code}. `,
			);
			expect(failure.message).not.toContain('private');
			expect(failure.cause).toBe(thrown);
		}
	});

	test('rejects invalid standalone options before connecting', async () => {
		let connected = false;

		const connect = () => {
			connected = true;
			throw new Error('Must not connect.');
		};

		await expect(
			assertOperationsDatabase(
				{
					...options,
					url: 'mysql://operations:operations-secret@localhost/app',
				},
				connect,
			),
		).rejects.toThrow(TypeError);
		await expect(
			assertOperationsDatabase(
				{
					...options,
					url: 'invalid',
				},
				connect,
			),
		).rejects.toThrow('explicit PostgreSQL URLs');
		expect(connected).toBe(false);
	});
});
