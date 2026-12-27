import { expect, spyOn, test } from 'bun:test';

import { SQL } from 'bun';

import * as nativePostgres from '#core/database/postgresNative';

import {
	ensureDatabase,
	resolveDatabaseOptions,
	withMigrationDatabase,
	withMigrationStatusDatabase,
} from '../../src/bootstrap/databaseCommands';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { quoteSqlIdentifier } from '../../src/core/tenant/postgresAppRole';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { withMigrationPostgres } from '../helpers/migrationPostgres';
import { restoreEnvVar } from '../helpers/restoreEnv';

test('migration status refuses a mismatched live database and releases its connection', () =>
	withIsolatedPostgres(async (expected) => {
		await withIsolatedPostgres(async (actual) => {
			const reached = nativePostgres.createBunSqlPool({ url: actual.url, max: 1 });

			const connect = spyOn(nativePostgres, 'createBunSqlPool').mockReturnValueOnce(reached);

			let operations = 0;

			try {
				await expect(
					withMigrationStatusDatabase({ url: expected.url }, {}, async () => {
						operations++;
					}),
				).rejects.toThrow(
					'PostgreSQL connection reached a different database. Refusing migration status.',
				);
				expect(connect).toHaveBeenCalledWith({ url: expected.url, max: 1 });
				expect(operations).toBe(0);
				await expect(reached.unsafe('SELECT 1')).rejects.toThrow();
			} finally {
				connect.mockRestore();
				await reached.close();
			}
		}, 'status_wrong_db');
	}, 'status_expected_db'));

test('local pre-migration provisioning preserves a restricted login and rejects a disabled one', () =>
	withMigrationPostgres(async (database) => {
		const admin = new SQL(postgresUrlOptions(database.url));

		const runtime = new SQL(postgresUrlOptions(database.runtimeUrl));

		const role = new URL(database.runtimeUrl).username;

		const options = { runtimeUrl: database.runtimeUrl, migrationUrl: database.url };

		try {
			await admin.unsafe('CREATE TABLE provisional_records (id int)');
			await ensureDatabase(options);
			expect(await runtime.unsafe('SELECT current_user::text AS login')).toEqual([{ login: role }]);
			await expect(runtime.unsafe('SELECT * FROM provisional_records')).rejects.toMatchObject({
				errno: '42501',
			});
			await admin.unsafe(`ALTER ROLE ${quoteSqlIdentifier(role)} NOLOGIN`);
			await expect(ensureDatabase(options)).rejects.toThrow(
				'The configured runtime role must be a restricted PostgreSQL login.',
			);
			expect(
				await admin.unsafe('SELECT rolcanlogin FROM pg_roles WHERE rolname=$1', [role]),
			).toEqual([{ rolcanlogin: false }]);
		} finally {
			await runtime.close();
			await admin.close();
		}
	}, 'preserved_runtime_role'));

test('database configuration copies the URL it reads and prefers APP_DATABASE_URL', () => {
	const env = { APP_ENV: 'local', DATABASE_URL: 'postgresql://runtime:secret@localhost/selected' };

	const resolved = resolveDatabaseOptions(env);

	env.DATABASE_URL = 'changed';
	expect(resolved).toEqual({
		url: 'postgresql://runtime:secret@localhost/selected',
		max: 5,
		idleTimeout: 30,
		maxLifetime: 3600,
		connectionTimeout: 10,
		poolTimeout: 3,
	});
	expect(
		resolveDatabaseOptions({
			APP_DATABASE_URL: 'postgres://app@localhost/override',
			DATABASE_URL: 'ignored',
		}),
	).toEqual({
		url: 'postgres://app@localhost/override',
		max: 5,
		idleTimeout: 30,
		maxLifetime: 3600,
		connectionTimeout: 10,
		poolTimeout: 3,
	});
});

test('provisioning refuses a database URL without a runtime login before connecting', async () => {
	await expect(
		ensureDatabase({
			runtimeUrl: 'postgresql://:secret@localhost/app',
			migrationUrl: 'postgresql://admin@localhost/app',
		}),
	).rejects.toThrow('requires an explicit runtime login');
});

test('PostgreSQL migration execution closes its own connection on success and failure', () =>
	withIsolatedPostgres(async (database) => {
		const options = { url: database.url };

		const controls = {
			environment: { MIGRATION_DATABASE_URL: database.url },
			grantRuntimePrivileges: false,
		};

		let retained: Parameters<Parameters<typeof withMigrationDatabase>[1]>[0] | undefined;

		expect(
			await withMigrationDatabase(
				options,
				async (db) => {
					retained = db;
					await db.unsafe('CREATE TABLE command_test (id INTEGER)');

					return 42;
				},
				controls,
			),
		).toBe(42);

		if (!retained) {
			throw new Error('Migration callback did not run.');
		}

		await expect(retained.unsafe('SELECT 1')).rejects.toThrow();
		const failure = new Error('migration failure');

		await expect(
			withMigrationDatabase(
				options,
				async (db) => {
					retained = db;
					throw failure;
				},
				controls,
			),
		).rejects.toBe(failure);

		if (!retained) {
			throw new Error('Migration callback did not run.');
		}

		await expect(retained.unsafe('SELECT 1')).rejects.toThrow();
		const reader = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			expect([
				...(await reader.unsafe("SELECT to_regclass('command_test')::text AS name")),
			]).toEqual([{ name: 'command_test' }]);
		} finally {
			await reader.close();
		}
	}, 'b3_commands'));

test('migration execution without controls reads the process environment', () =>
	withMigrationPostgres(async (database) => {
		const previous = {
			MIGRATION_DATABASE_URL: process.env.MIGRATION_DATABASE_URL,
			APP_ENV: process.env.APP_ENV,
			TENANCY_DRIVER: process.env.TENANCY_DRIVER,
		};

		process.env.MIGRATION_DATABASE_URL = database.url;
		process.env.APP_ENV = 'testing';
		delete process.env.TENANCY_DRIVER;

		try {
			expect(
				await withMigrationDatabase({ url: database.runtimeUrl }, async (db) => {
					const [row] = await db.unsafe<{ name: string }>('SELECT current_database() AS name');

					return row?.name;
				}),
			).toBe(new URL(database.url).pathname.slice(1));
		} finally {
			for (const [name, value] of Object.entries(previous)) {
				restoreEnvVar(name, value);
			}
		}
	}, 'b3_ambient_controls'));

test('provisioning rejects malformed and missing database names before native connections', async () => {
	for (const runtimeUrl of [
		'not a URL',
		'postgresql://root@localhost/',
		`postgresql://root@localhost/${'n'.repeat(64)}`,
	]) {
		await expect(ensureDatabase({ runtimeUrl })).rejects.toThrow();
	}

	await expect(
		ensureDatabase({
			runtimeUrl: `postgresql://app:secret@localhost/${'n'.repeat(64)}`,
			migrationUrl: 'postgresql://admin@localhost/unused',
		}),
	).rejects.toThrow('PostgreSQL limits identifiers to 63 bytes');
});

test.skipIf(!process.env.MIGRATION_DATABASE_URL)(
	'owned PostgreSQL provisioning and migration helpers grant runtime reads and close their connections',
	async () => {
		const { SQL } = await import('bun');

		const adminUrl = process.env.MIGRATION_DATABASE_URL ?? '';

		const control = new SQL(postgresUrlOptions(adminUrl));

		const name = `strata_command_${crypto.randomUUID().replaceAll('-', '')}`;

		const migration = new URL(adminUrl);

		migration.pathname = `/${name}`;
		const runtime = new URL(process.env.APP_DATABASE_URL ?? adminUrl);

		runtime.pathname = `/${name}`;

		let retained: Parameters<Parameters<typeof withMigrationDatabase>[1]>[0] | undefined;

		try {
			await ensureDatabase({ runtimeUrl: runtime.href, migrationUrl: migration.href });
			expect(
				await withMigrationDatabase(
					{ url: runtime.href },
					async (db) => {
						retained = db;
						await db.unsafe('CREATE TABLE owned_command (id INTEGER)');
						await db.unsafe('INSERT INTO owned_command VALUES (7)');

						return 7;
					},
					{ environment: { MIGRATION_DATABASE_URL: migration.href } },
				),
			).toBe(7);

			if (!retained) {
				throw new Error('Migration callback did not run.');
			}

			await expect(retained.unsafe('SELECT 1')).rejects.toThrow();
			const reader = new SQL(postgresUrlOptions(runtime.href));

			try {
				expect(await reader.unsafe('SELECT id FROM owned_command')).toEqual([{ id: 7 }]);
			} finally {
				await reader.close();
			}
			const failure = new Error('owned PostgreSQL migration failed');

			await expect(
				withMigrationDatabase(
					{ url: runtime.href },
					async (db) => {
						retained = db;
						throw failure;
					},
					{
						environment: { MIGRATION_DATABASE_URL: migration.href },
						grantRuntimePrivileges: false,
					},
				),
			).rejects.toBe(failure);
			await expect(retained.unsafe('SELECT 1')).rejects.toThrow();
		} finally {
			await control.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);

			await control.close();
		}
	},
);

test('a server URL must be complete', () => {
	for (const url of [
		'postgres:',
		'postgresql://',
		'postgres:local',
		'postgresql://user:secret@ host',
	]) {
		expect(() => resolveDatabaseOptions({ DATABASE_URL: url })).toThrow(
			/^DATABASE_URL is an incomplete (postgres|postgresql): URL\. Expected/,
		);
	}

	expect(() => resolveDatabaseOptions({ DATABASE_URL: 'postgres://user:secret@ host' })).toThrow(
		expect.not.stringContaining('secret'),
	);
});

test('a database URL for another engine fails before anything opens, without credentials', () => {
	for (const [url, message] of [
		[
			'mysql://admin:hunter2@db/app',
			'DATABASE_URL starts with "mysql:". Expected a postgres:// or postgresql:// URL.',
		],
		[
			// A SQLite file URL is no database URL Strata knows, and its path is not echoed.
			'sqlite:./storage/app.sqlite',
			'DATABASE_URL is not a database URL. Expected a postgres:// or postgresql:// URL.',
		],
		[
			'sqlite:///var/app.sqlite',
			'DATABASE_URL starts with "sqlite:". Expected a postgres:// or postgresql:// URL.',
		],
		[
			'./storage/app.sqlite',
			'DATABASE_URL is not a database URL. Expected a postgres:// or postgresql:// URL.',
		],
		[
			// Text before a colon is not a scheme unless it names a database or `//` follows it,
			// so a scheme-less user name is never echoed.
			'admin:hunter2@db/app',
			'DATABASE_URL is not a database URL. Expected a postgres:// or postgresql:// URL.',
		],
		[
			'redis://admin:hunter2@db/0',
			'DATABASE_URL starts with "redis:". Expected a postgres:// or postgresql:// URL.',
		],
	] as const) {
		expect(() => resolveDatabaseOptions({ DATABASE_URL: url })).toThrow(new TypeError(message));
	}

	expect(() =>
		resolveDatabaseOptions({ APP_DATABASE_URL: 'mysql://admin:hunter2@db/app' }),
	).toThrow('APP_DATABASE_URL starts with "mysql:"');

	let message = '';

	try {
		resolveDatabaseOptions({ DATABASE_URL: 'mysql://admin:hunter2@db/app' });
	} catch (error) {
		message = String(error);
	}

	expect(message).not.toContain('hunter2');
	expect(resolveDatabaseOptions({ DATABASE_URL: 'POSTGRESQL://db/app' })).toMatchObject({
		url: 'POSTGRESQL://db/app',
	});
});
