import { describe, expect, test } from 'bun:test';

import {
	assertSupportedPostgresVersion,
	POSTGRES_SERVER_VERSION_SQL,
	SUPPORTED_POSTGRES_MAJORS,
} from '../../src/core/database/postgresVersion.ts';
import {
	ensurePostgresDatabaseAndAppRole,
	openPostgresAdminConnection,
	type PostgresSql,
} from '../../src/core/tenant/postgresAppRole.ts';

const RUNTIME_URL = 'postgresql://strata_app:secret@localhost/strata_db';

const MIGRATION_URL = 'postgresql://postgres:secret@localhost/strata_db';

describe('assertSupportedPostgresVersion', () => {
	test('PostgreSQL 19 is the only supported major', () => {
		expect(SUPPORTED_POSTGRES_MAJORS).toEqual([19]);
	});

	test('accepts every PostgreSQL 19 release, as text or number', () => {
		for (const value of ['190000', '190004', ' 190012 ', 190000, 199999]) {
			expect(() => assertSupportedPostgresVersion({ server_version_num: value })).not.toThrow();
		}
	});

	test('rejects older and newer majors by name', () => {
		for (const [value, major] of [
			['160004', 16],
			['170006', 17],
			['180004', 18],
			['200000', 20],
			['1000000', 100],
		] as const) {
			expect(() => assertSupportedPostgresVersion({ server_version_num: value })).toThrow(
				`Strata requires PostgreSQL 19; the server runs PostgreSQL ${major}.`,
			);
		}
	});

	test('rejects a missing or unreadable version', () => {
		for (const row of [
			undefined,
			{},
			{ server_version_num: undefined },
			{ server_version_num: null },
			{ server_version_num: '' },
			{ server_version_num: '19.0' },
			{ server_version_num: 'abc' },
			{ server_version_num: '1900' },
			{ server_version_num: '19000000' },
			{ server_version_num: -190000 },
			{ server_version_num: 190000.5 },
			{ server_version_num: true },
			{ server_version_num: ['190000'] },
		]) {
			expect(() => assertSupportedPostgresVersion(row)).toThrow(
				'Strata requires PostgreSQL 19; the server did not report a readable version.',
			);
		}
	});
});

function serverReporting(version: string): {
	readonly statements: string[];
	readonly opened: string[];
	closes: number;
	readonly connect: (url: string) => PostgresSql;
} {
	const server = {
		statements: [] as string[],
		opened: [] as string[],
		closes: 0,
		connect(url: string): PostgresSql {
			server.opened.push(url);

			return {
				async unsafe<T>(query: string): Promise<T[]> {
					server.statements.push(query);

					if (query === 'SELECT current_database() AS name') {
						return [{ name: new URL(url).pathname.slice(1) }] as T[];
					}

					if (query === POSTGRES_SERVER_VERSION_SQL) {
						return [{ server_version_num: version }] as T[];
					}

					return [] as T[];
				},
				close() {
					server.closes++;
				},
			};
		},
	};

	return server;
}

describe('administrative connections', () => {
	test('refuse a PostgreSQL 18 server, close it and try no other credential', async () => {
		const server = serverReporting('180004');

		await expect(
			openPostgresAdminConnection({
				runtimeUrl: RUNTIME_URL,
				migrationUrl: MIGRATION_URL,
				production: false,
				connect: server.connect,
				warn: () => undefined,
			}),
		).rejects.toThrow('Strata requires PostgreSQL 19; the server runs PostgreSQL 18.');

		expect(server.opened).toHaveLength(1);
		expect(server.closes).toBe(1);
		expect(server.statements).toEqual([
			'SELECT current_database() AS name',
			POSTGRES_SERVER_VERSION_SQL,
		]);
	});

	test('provisioning issues no role or database statement on a PostgreSQL 20 server', async () => {
		const server = serverReporting('200000');

		await expect(
			ensurePostgresDatabaseAndAppRole({
				runtimeUrl: RUNTIME_URL,
				migrationUrl: MIGRATION_URL,
				production: false,
				connect: server.connect,
				warn: () => undefined,
			}),
		).rejects.toThrow('Strata requires PostgreSQL 19; the server runs PostgreSQL 20.');

		expect(server.closes).toBe(server.opened.length);
		expect(
			server.statements.filter(
				(statement) =>
					statement !== 'SELECT current_database() AS name' &&
					statement !== POSTGRES_SERVER_VERSION_SQL,
			),
		).toEqual([]);
	});

	test('a failure to read the version closes the connection and is reported as is', async () => {
		let closes = 0;

		await expect(
			openPostgresAdminConnection({
				runtimeUrl: RUNTIME_URL,
				migrationUrl: MIGRATION_URL,
				production: false,
				warn: () => undefined,
				connect: () => ({
					async unsafe<T>(query: string): Promise<T[]> {
						if (query === POSTGRES_SERVER_VERSION_SQL) {
							throw new Error('version read failed');
						}

						return [{ name: 'strata_db' }] as T[];
					},
					close() {
						closes++;
					},
				}),
			}),
		).rejects.toThrow('version read failed');

		expect(closes).toBe(1);
	});

	test('accept a PostgreSQL 19 server', async () => {
		const server = serverReporting('190000');

		const sql = await openPostgresAdminConnection({
			runtimeUrl: RUNTIME_URL,
			migrationUrl: MIGRATION_URL,
			production: false,
			connect: server.connect,
			warn: () => undefined,
		});

		expect(server.closes).toBe(0);
		await sql.close?.();
	});
});
