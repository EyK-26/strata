import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { runWithSqlDialect } from '@getstrata/core/database/dialect';
import type { MigrationDatabase } from '@getstrata/core/database/migrations/types';
import type { DatabaseConnectionOptions } from '@getstrata/core/database/session';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';
import {
	ensurePostgresDatabaseAndAppRole,
	POSTGRES_APP_ROLE_PASSWORD,
} from '@getstrata/core/tenant/enableTenantRls';

type Environment = Readonly<Record<string, string | undefined>>;

type Driver = DatabaseConnectionOptions['driver'];

const DRIVER_SCHEMES: Readonly<Record<Driver, readonly string[]>> = Object.freeze({
	pgsql: ['postgres', 'postgresql'],
	mysql: ['mysql', 'mariadb'],
	sqlite: ['sqlite'],
});

const KNOWN_SCHEMES: ReadonlySet<string> = new Set(Object.values(DRIVER_SCHEMES).flat());

/**
 * The URL's scheme, lowercased. A single letter is a Windows drive, and text before a colon
 * counts as a scheme only when it is a database scheme or `//` follows it, so a value such as
 * `admin:password@host/app` is never reported back.
 */
function urlScheme(url: string): string | undefined {
	const match = /^([a-z][a-z0-9+.-]*):(\/\/)?/i.exec(url.trim());

	const scheme = match?.[1]?.toLowerCase();

	return scheme !== undefined &&
		scheme.length > 1 &&
		(match?.[2] !== undefined || KNOWN_SCHEMES.has(scheme))
		? scheme
		: undefined;
}

function describeScheme(scheme: string | undefined): string {
	return scheme === undefined ? 'is not a database URL' : `starts with "${scheme}:"`;
}

/**
 * A URL for another database fails before anything opens: a sqlite application would
 * otherwise create a file named after a postgres:// URL. Only a recognised scheme is reported,
 * so credentials in the URL never reach the message.
 */
function assertUrlMatchesDriver(driver: Driver, scheme: string | undefined, source: string): void {
	if (scheme === undefined ? driver === 'sqlite' : DRIVER_SCHEMES[driver].includes(scheme)) {
		return;
	}

	const expected = DRIVER_SCHEMES[driver].map((name) =>
		name === 'sqlite' ? 'sqlite:' : `${name}://`,
	);

	throw new TypeError(
		`This application uses the ${driver} driver, but ${source} ${describeScheme(scheme)}. Expected a ${expected.join(' or ')} URL${driver === 'sqlite' ? ' or a file path' : ''}.`,
	);
}

/**
 * A server URL needs `//` and something after it (`postgres:///app` reaches a local socket);
 * `postgres:`, `postgres://` or `postgres:local` would otherwise fail only at connect time.
 * The message names the scheme alone, so nothing from the URL's credentials is shown.
 */
function assertCompleteServerUrl(url: string, scheme: string, source: string): void {
	if (scheme !== 'sqlite' && !/^[^:]+:\/\/\S+$/.test(url.trim())) {
		throw new TypeError(
			`${source} is an incomplete ${scheme}: URL. Expected ${scheme}://host/database.`,
		);
	}
}

/**
 * An assembly that declares no driver takes it from the URL, so the URL must name one and
 * be complete, sqlite included: there is no default file to fall back to here. As above,
 * only a recognised scheme is reported.
 */
export function assertDatabaseUrlNamesDriver(url: string, variable: string): void {
	const scheme = urlScheme(url);

	if (scheme === undefined || !KNOWN_SCHEMES.has(scheme)) {
		throw new TypeError(
			`${variable} ${describeScheme(scheme)}. Expected a postgres://, postgresql://, mysql://, mariadb:// or sqlite: URL.`,
		);
	}

	assertCompleteServerUrl(url, scheme, variable);

	if (scheme === 'sqlite' && !/^sqlite:(?:\/\/)?\S+$/i.test(url.trim())) {
		throw new TypeError(`${variable} is an incomplete sqlite: URL. Expected sqlite:path/to/file.`);
	}
}

/** Resolve a configuration snapshot without opening a connection or mutating the environment. */
export function resolveDatabaseOptions(
	environment: Environment,
	defaults: { driver: Driver; defaultUrl?: string; root?: string },
): DatabaseConnectionOptions {
	const production = isProductionEnv(environment);

	const variable = (['APP_DATABASE_URL', 'DATABASE_URL'] as const).find((name) =>
		environment[name]?.trim(),
	);

	const url = variable
		? environment[variable]?.trim()
		: !production || defaults.driver === 'sqlite'
			? defaults.defaultUrl?.trim()
			: undefined;

	if (!url) {
		throw new Error('DATABASE_URL or APP_DATABASE_URL is required in production/staging.');
	}

	const scheme = urlScheme(url);

	const source = variable ?? "the application's default database URL";

	assertUrlMatchesDriver(defaults.driver, scheme, source);

	if (scheme !== undefined) {
		assertCompleteServerUrl(url, scheme, source);
	}

	if (defaults.driver === 'sqlite') {
		const path = scheme === undefined ? url : url.slice(scheme.length + 1).replace(/^\/\//, '');

		const filename = path || './storage/app.sqlite';

		return Object.freeze({
			driver: 'sqlite',
			filename:
				filename === ':memory:' ? filename : resolve(defaults.root ?? process.cwd(), filename),
		});
	}

	return defaults.driver === 'pgsql'
		? Object.freeze({ driver: 'pgsql', url, max: 5 })
		: Object.freeze({ driver: 'mysql', url });
}

function safeDatabaseName(url: string): string {
	let name: string;

	try {
		name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
	} catch {
		throw new Error('DATABASE_URL is not a valid database URL.');
	}

	if (!name) {
		throw new Error('DATABASE_URL is missing a database name.');
	}

	if (!/^[A-Za-z0-9_]+$/.test(name)) {
		throw new Error(`Refusing to create a database with an unsafe name: ${name}`);
	}

	return name;
}

interface ProvisionDatabaseOptions {
	readonly driver: 'pgsql' | 'mysql';
	readonly runtimeUrl: string;
	readonly migrationUrl?: string;
	readonly password?: string;
	readonly production: boolean;
	readonly provision?: boolean;
}

/** Provision only when explicitly selected, with production defaulting to resolution only. */
export async function ensureDatabase(options: ProvisionDatabaseOptions): Promise<string> {
	if (!(options.provision ?? !options.production)) {
		return options.runtimeUrl;
	}

	if (options.driver === 'pgsql') {
		if (options.production) {
			if (!options.migrationUrl?.trim()) {
				throw new Error('MIGRATION_DATABASE_URL is required for production/staging provisioning.');
			}

			if (!options.password?.trim() || options.password === POSTGRES_APP_ROLE_PASSWORD) {
				throw new Error(
					'Set an explicit non-development STRATA_APP_PASSWORD for production/staging provisioning.',
				);
			}
		}

		await ensurePostgresDatabaseAndAppRole({
			runtimeUrl: options.runtimeUrl,
			migrationUrl: options.migrationUrl,
			password: options.password ?? POSTGRES_APP_ROLE_PASSWORD,
		});
	} else {
		const name = safeDatabaseName(options.runtimeUrl);

		const admin = new URL(options.migrationUrl?.trim() || options.runtimeUrl);

		admin.pathname = '/';
		const { createConnection } = await import('mysql2/promise');

		const connection = await createConnection(admin.toString());

		try {
			await connection.query(`CREATE DATABASE IF NOT EXISTS ${name}`);
		} finally {
			await connection.end();
		}
	}

	return options.runtimeUrl;
}

/** Schema commands own one connection, including dialect selection, grants and cleanup. */
export async function withMigrationDatabase<T>(
	options: DatabaseConnectionOptions,
	operation: (database: MigrationDatabase) => Promise<T>,
	controls: { readonly environment?: Environment; readonly grantRuntimePrivileges?: boolean } = {},
): Promise<T> {
	const environment = Object.freeze({ ...(controls.environment ?? process.env) });

	let connection: MigrationDatabase & { close?: () => void | Promise<void> };

	if (options.driver === 'pgsql') {
		const { openPostgresAdminConnection } = await import('@getstrata/core/tenant/enableTenantRls');

		connection = await openPostgresAdminConnection({
			runtimeUrl: options.url,
			migrationUrl: environment.MIGRATION_DATABASE_URL,
		});
	} else if (options.driver === 'mysql') {
		const { createMysqlConnection } = await import('@getstrata/core/database/mysqlConnection');

		connection = createMysqlConnection(environment.MIGRATION_DATABASE_URL?.trim() || options.url);
	} else {
		if (options.filename !== ':memory:') {
			mkdirSync(dirname(options.filename), { recursive: true });
		}

		const { createSqliteConnection } = await import('@getstrata/core/database/sqliteConnection');

		connection = createSqliteConnection(options.filename);
	}

	try {
		const result = await runWithSqlDialect(options.driver, () => operation(connection));

		if (options.driver === 'pgsql' && controls.grantRuntimePrivileges !== false) {
			const { grantPostgresAppRolePrivileges, postgresDatabaseNameFromUrl } =
				await import('@getstrata/core/tenant/enableTenantRls');

			await grantPostgresAppRolePrivileges(connection, {
				database: postgresDatabaseNameFromUrl(options.url),
			});
		}

		return result;
	} finally {
		await connection.close?.();
	}
}
