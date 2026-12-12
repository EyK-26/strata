import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { currentSqlDialect } from '@getstrata/core/database/dialect';

import {
	ensureDatabase,
	resolveDatabaseOptions,
	withMigrationDatabase,
} from '../../src/bootstrap/databaseCommands';

let directory: string | undefined;

afterEach(async () => {
	if (directory) {
		await rm(directory, { recursive: true, force: true });
	}
});

test('database configuration copies explicit URLs and limits network defaults to development', () => {
	const defaults = {
		driver: 'pgsql' as const,
		defaultUrl: 'postgresql://app:secret@localhost/default',
	};

	const env = { APP_ENV: 'local', DATABASE_URL: 'postgresql://runtime:secret@localhost/selected' };

	const resolved = resolveDatabaseOptions(env, defaults);

	env.DATABASE_URL = 'changed';
	expect(resolved).toEqual({
		driver: 'pgsql',
		url: 'postgresql://runtime:secret@localhost/selected',
		max: 5,
	});
	expect(
		resolveDatabaseOptions(
			{ APP_DATABASE_URL: 'mysql://app@localhost/override', DATABASE_URL: 'ignored' },
			{ driver: 'mysql' },
		),
	).toEqual({ driver: 'mysql', url: 'mysql://app@localhost/override' });
	expect(resolveDatabaseOptions({ APP_ENV: 'local' }, defaults)).toEqual({
		driver: 'pgsql',
		url: defaults.defaultUrl,
		max: 5,
	});
	for (const APP_ENV of ['production', 'staging']) {
		expect(() => resolveDatabaseOptions({ APP_ENV }, defaults)).toThrow('required');
	}

	expect(
		resolveDatabaseOptions(
			{ APP_ENV: 'production' },
			{ driver: 'sqlite', defaultUrl: 'sqlite:./storage/app.sqlite' },
		),
	).toEqual({ driver: 'sqlite', filename: resolve('./storage/app.sqlite') });
});

test('production database resolution performs no provisioning or environment mutation', async () => {
	const previous = process.env.DATABASE_URL;

	for (const driver of ['pgsql', 'mysql'] as const) {
		const url = `${driver}://runtime@unreachable/existing`;

		expect(await ensureDatabase({ driver, runtimeUrl: url, production: true })).toBe(url);
		expect(
			await ensureDatabase({ driver, runtimeUrl: url, production: false, provision: false }),
		).toBe(url);
	}

	expect(process.env.DATABASE_URL).toBe(previous);
});

test('provisioning validates administrative credentials and identifiers before connecting', async () => {
	const options = {
		driver: 'pgsql' as const,
		runtimeUrl: 'postgresql://runtime@localhost/app',
		production: true,
		provision: true,
	};

	await expect(ensureDatabase(options)).rejects.toThrow('MIGRATION_DATABASE_URL');
	await expect(
		ensureDatabase({ ...options, migrationUrl: 'postgresql://admin@localhost/app' }),
	).rejects.toThrow('STRATA_APP_PASSWORD');
	await expect(
		ensureDatabase({
			...options,
			migrationUrl: 'postgresql://admin@localhost/app',
			password: 'dev-strata-app-change-me',
		}),
	).rejects.toThrow('STRATA_APP_PASSWORD');
	await expect(
		ensureDatabase({
			driver: 'mysql',
			runtimeUrl: 'mysql://root@localhost/unsafe-name',
			production: false,
		}),
	).rejects.toThrow('unsafe name');
});

test('migration execution selects dialect and closes its own connection on success and failure', async () => {
	directory = await mkdtemp(join(tmpdir(), 'strata-migration-command-'));
	const options = { driver: 'sqlite' as const, filename: join(directory, 'nested/app.sqlite') };

	let retained: Parameters<Parameters<typeof withMigrationDatabase>[1]>[0] | undefined;

	expect(
		await withMigrationDatabase(options, async (db) => {
			retained = db;
			expect(currentSqlDialect().driver).toBe('sqlite');
			await db.unsafe('CREATE TABLE command_test (id INTEGER)');

			return 42;
		}),
	).toBe(42);

	if (!retained) {
		throw new Error('Migration callback did not run.');
	}

	await expect(retained.unsafe('SELECT 1')).rejects.toThrow();
	const failure = new Error('migration failure');

	await expect(
		withMigrationDatabase(options, async (db) => {
			retained = db;
			throw failure;
		}),
	).rejects.toBe(failure);

	if (!retained) {
		throw new Error('Migration callback did not run.');
	}

	await expect(retained.unsafe('SELECT 1')).rejects.toThrow();
});

test('SQLite filenames use the explicit application root while absolute and in-memory selections stay exact', () => {
	for (const DATABASE_URL of [
		'sqlite:./data/app.sqlite',
		'./data/app.sqlite',
		'sqlite://./data/app.sqlite',
	]) {
		expect(
			resolveDatabaseOptions({ DATABASE_URL }, { driver: 'sqlite', root: '/tmp/selected-app' }),
		).toEqual({ driver: 'sqlite', filename: '/tmp/selected-app/data/app.sqlite' });
	}

	for (const DATABASE_URL of [':memory:', 'sqlite::memory:']) {
		expect(
			resolveDatabaseOptions({ DATABASE_URL }, { driver: 'sqlite', root: '/tmp/selected-app' }),
		).toEqual({ driver: 'sqlite', filename: ':memory:' });
	}

	for (const DATABASE_URL of [
		'/tmp/absolute.sqlite',
		'sqlite:/tmp/absolute.sqlite',
		'sqlite:///tmp/absolute.sqlite',
	]) {
		expect(
			resolveDatabaseOptions({ DATABASE_URL }, { driver: 'sqlite', root: '/tmp/selected-app' }),
		).toEqual({ driver: 'sqlite', filename: '/tmp/absolute.sqlite' });
	}
});

test('provisioning rejects malformed and missing database names before native connections', async () => {
	for (const runtimeUrl of [
		'not a URL',
		'mysql://root@localhost/',
		'mysql://root@localhost/unsafe-name',
	]) {
		await expect(
			ensureDatabase({ driver: 'mysql', runtimeUrl, production: false }),
		).rejects.toThrow();
	}

	await expect(
		ensureDatabase({
			driver: 'pgsql',
			runtimeUrl: 'postgresql://app@localhost/unsafe-name',
			migrationUrl: 'postgresql://admin@localhost/unused',
			password: 'explicit-production-secret',
			production: true,
			provision: true,
		}),
	).rejects.toThrow('unsafe');
});

test.skipIf(!process.env.MIGRATION_DATABASE_URL)(
	'owned PostgreSQL migration helpers grant runtime reads and close on success and failure',
	async () => {
		const { SQL } = await import('bun');

		const adminUrl = process.env.MIGRATION_DATABASE_URL ?? '';

		const control = new SQL(adminUrl);

		const name = `strata_command_${crypto.randomUUID().replaceAll('-', '')}`;

		const migration = new URL(adminUrl);

		migration.pathname = `/${name}`;
		const runtime = new URL(process.env.APP_DATABASE_URL ?? adminUrl);

		runtime.pathname = `/${name}`;
		let created = false;

		let retained: Parameters<Parameters<typeof withMigrationDatabase>[1]>[0] | undefined;

		try {
			await control.unsafe(`CREATE DATABASE ${name}`);
			created = true;
			expect(
				await withMigrationDatabase(
					{ driver: 'pgsql', url: runtime.href },
					async (db) => {
						retained = db;
						expect(currentSqlDialect().driver).toBe('pgsql');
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
			const reader = new SQL(runtime.href);

			try {
				expect(await reader.unsafe('SELECT id FROM owned_command')).toEqual([{ id: 7 }]);
			} finally {
				await reader.close();
			}
			const failure = new Error('owned PostgreSQL migration failed');

			await expect(
				withMigrationDatabase(
					{ driver: 'pgsql', url: runtime.href },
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
			if (created) {
				await control.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
			}

			await control.close();
		}
	},
);

test.skipIf(!process.env.MYSQL_OBSERVABILITY_ADMIN_URL)(
	'owned MySQL provisioning and migration helpers close their native connections',
	async () => {
		const { createConnection } = await import('mysql2/promise');

		const adminUrl = process.env.MYSQL_OBSERVABILITY_ADMIN_URL ?? '';

		const control = await createConnection(adminUrl);

		const name = `strata_command_${crypto.randomUUID().replaceAll('-', '')}`;

		const url = new URL(adminUrl);

		url.pathname = `/${name}`;
		let created = false;

		let retained: Parameters<Parameters<typeof withMigrationDatabase>[1]>[0] | undefined;

		try {
			expect(
				await ensureDatabase({
					driver: 'mysql',
					runtimeUrl: url.href,
					migrationUrl: adminUrl,
					production: true,
					provision: true,
				}),
			).toBe(url.href);
			created = true;
			expect(
				await withMigrationDatabase(
					{ driver: 'mysql', url: url.href },
					async (db) => {
						retained = db;
						expect(currentSqlDialect().driver).toBe('mysql');
						await db.unsafe('CREATE TABLE owned_command(id INTEGER)');
						await db.unsafe('INSERT INTO owned_command VALUES (7)');

						return 7;
					},
					{ environment: { MIGRATION_DATABASE_URL: url.href } },
				),
			).toBe(7);

			if (!retained) {
				throw new Error('Migration callback did not run.');
			}

			await expect(retained.unsafe('SELECT 1')).rejects.toThrow();
			const failure = new Error('owned MySQL migration failed');

			await expect(
				withMigrationDatabase(
					{ driver: 'mysql', url: url.href },
					async (db) => {
						retained = db;
						throw failure;
					},
					{ environment: {} },
				),
			).rejects.toBe(failure);
			await expect(retained.unsafe('SELECT 1')).rejects.toThrow();
			const [rows] = await control.query<import('mysql2/promise').RowDataPacket[]>(
				`SELECT id FROM ${name}.owned_command`,
			);

			expect(rows.map((row) => row.id)).toEqual([7]);
		} finally {
			if (created) {
				await control.query(`DROP DATABASE ${name}`);
			}

			await control.end();
		}
	},
);

test('sqlite and mysql URLs are read by their scheme, whatever its case', () => {
	for (const url of [':memory:', 'sqlite::memory:', 'SQLITE::memory:', 'sqlite://:memory:']) {
		expect(resolveDatabaseOptions({ DATABASE_URL: url }, { driver: 'sqlite' })).toEqual({
			driver: 'sqlite',
			filename: ':memory:',
		});
	}

	for (const [url, file] of [
		['SQLITE:./data/app.sqlite', '/r/data/app.sqlite'],
		['sqlite:///abs/app.sqlite', '/abs/app.sqlite'],
		['./data/app.sqlite', '/r/data/app.sqlite'],
		['sqlite:', '/r/storage/app.sqlite'],
	] as const) {
		expect(resolveDatabaseOptions({ DATABASE_URL: url }, { driver: 'sqlite', root: '/r' })).toEqual(
			{
				driver: 'sqlite',
				filename: file,
			},
		);
	}

	expect(
		resolveDatabaseOptions({ DATABASE_URL: 'mariadb://u:p@db/app' }, { driver: 'mysql' }),
	).toEqual({ driver: 'mysql', url: 'mariadb://u:p@db/app' });
});

test('a server URL must be complete, while sqlite: alone still selects the default file', () => {
	for (const [driver, url] of [
		['pgsql', 'postgres:'],
		['pgsql', 'postgresql://'],
		['pgsql', 'postgres:local'],
		['mysql', 'mysql:'],
		['mysql', 'mariadb://user:secret@ host'],
	] as const) {
		expect(() => resolveDatabaseOptions({ DATABASE_URL: url }, { driver })).toThrow(
			/^DATABASE_URL is an incomplete (postgres|postgresql|mysql|mariadb): URL\. Expected/,
		);
	}

	expect(() =>
		resolveDatabaseOptions({ DATABASE_URL: 'mysql://user:secret@ host' }, { driver: 'mysql' }),
	).toThrow(expect.not.stringContaining('secret'));
	expect(
		resolveDatabaseOptions({ DATABASE_URL: 'sqlite:' }, { driver: 'sqlite', root: '/r' }),
	).toEqual({ driver: 'sqlite', filename: '/r/storage/app.sqlite' });
});

test("an application's default URL is named as such when it does not match the driver", () => {
	expect(() =>
		resolveDatabaseOptions(
			{ APP_ENV: 'local' },
			{ driver: 'pgsql', defaultUrl: 'sqlite::memory:' },
		),
	).toThrow(
		'This application uses the pgsql driver, but the application\'s default database URL starts with "sqlite:".',
	);
});

test('a database URL for another driver fails before anything opens, without credentials', () => {
	for (const [driver, url, message] of [
		[
			'sqlite',
			'postgres://admin:hunter2@db/app',
			'This application uses the sqlite driver, but DATABASE_URL starts with "postgres:". Expected a sqlite: URL or a file path.',
		],
		[
			'pgsql',
			'mysql://admin:hunter2@db/app',
			'This application uses the pgsql driver, but DATABASE_URL starts with "mysql:". Expected a postgres:// or postgresql:// URL.',
		],
		[
			'mysql',
			'sqlite:./storage/app.sqlite',
			'This application uses the mysql driver, but DATABASE_URL starts with "sqlite:". Expected a mysql:// or mariadb:// URL.',
		],
		[
			'pgsql',
			'./storage/app.sqlite',
			'This application uses the pgsql driver, but DATABASE_URL is not a database URL. Expected a postgres:// or postgresql:// URL.',
		],
		[
			// Text before a colon is not a scheme unless it names a database or `//` follows it,
			// so a scheme-less user name is never echoed.
			'pgsql',
			'admin:hunter2@db/app',
			'This application uses the pgsql driver, but DATABASE_URL is not a database URL. Expected a postgres:// or postgresql:// URL.',
		],
		[
			'pgsql',
			'redis://admin:hunter2@db/0',
			'This application uses the pgsql driver, but DATABASE_URL starts with "redis:". Expected a postgres:// or postgresql:// URL.',
		],
	] as const) {
		expect(() => resolveDatabaseOptions({ DATABASE_URL: url }, { driver })).toThrow(
			new TypeError(message),
		);
	}

	expect(() =>
		resolveDatabaseOptions(
			{ APP_DATABASE_URL: 'postgres://admin:hunter2@db/app' },
			{ driver: 'sqlite' },
		),
	).toThrow('but APP_DATABASE_URL starts with "postgres:"');

	let message = '';

	try {
		resolveDatabaseOptions(
			{ DATABASE_URL: 'postgres://admin:hunter2@db/app' },
			{ driver: 'mysql' },
		);
	} catch (error) {
		message = String(error);
	}

	expect(message).not.toContain('hunter2');
	expect(
		resolveDatabaseOptions({ DATABASE_URL: 'POSTGRESQL://db/app' }, { driver: 'pgsql' }),
	).toMatchObject({ driver: 'pgsql' });
	expect(
		resolveDatabaseOptions(
			{ DATABASE_URL: 'C:\\data\\app.sqlite' },
			{ driver: 'sqlite', root: '/' },
		),
	).toMatchObject({ driver: 'sqlite' });
});
