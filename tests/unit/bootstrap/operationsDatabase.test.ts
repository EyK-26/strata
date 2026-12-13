import { describe, expect, test } from 'bun:test';

import {
	assertOperationsDatabase,
	resolveOperationsDatabase,
} from '../../../src/bootstrap/operationsDatabase.ts';
import type { DatabaseConnectionOptions } from '../../../src/core/database/session.ts';

const main: DatabaseConnectionOptions = Object.freeze({
	driver: 'pgsql',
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

	test('retired tenancy cannot acquire or omit an operations login', () => {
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
			)?.driver,
		).toBe('pgsql');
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
		expect(() =>
			resolveOperationsDatabase({ OPERATIONS_DATABASE_URL: url }, {
				...main,
				driver: 'sqlite',
			} as unknown as DatabaseConnectionOptions),
		).toThrow('pgsql');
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
		for (const rows of [
			[],
			[{ ...allowed, login_role: 'other' }],
			[{ ...allowed, database_name: 'other' }],
			[{ ...allowed, runtime_isolated: false }],
			[{ ...allowed, bypass_rls: false }],
			[{ ...allowed, administrative: true }],
			[{ ...allowed, role_admin: true }],
			[{ ...allowed, session_role: false }],
		]) {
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
			).rejects.toThrow('validation failed');
			expect(closed).toBe(1);
		}
	});

	test('does not expose constructor, query or cleanup error details', async () => {
		const secret = new Error('postgres://admin:private-password@private-host/private-db');

		const failure = {
			message:
				'Operations database validation failed for OPERATIONS_DATABASE_URL login "operations". ' +
				'Configure a BYPASSRLS login role without administrative or role-management rights.',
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
					driver: 'sqlite',
				} as unknown as DatabaseConnectionOptions,
				connect,
			),
		).rejects.toThrow('pgsql');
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
