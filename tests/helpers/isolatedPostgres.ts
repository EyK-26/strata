/**
 * A throwaway PostgreSQL database per test, so that tests share no rows and no schema, however
 * many workers run them.
 *
 * Each database is created from `template0` on the server that `MIGRATION_DATABASE_URL` names,
 * and its name ends in `_test`. Call `drop()`, use
 * `withIsolatedPostgres`, or tie it to an application with `isolatedPostgresProvider`. A test
 * that kills a child calls `dropAbandonedPostgres` once it has exited.
 *
 * Every database and login a fixture creates carries the creator's process id in its name, so
 * what a killed run leaves behind is dropped by the next process that creates a database. A
 * name without one is never touched.
 */
import { SQL } from 'bun';

import type { Application, ProviderDefinition } from '#core/contracts/application';

interface IsolatedPostgres {
	/** The database's name: `strata_<label>_<creator pid>_<random>_test`. */
	readonly name: string;
	/** A URL for the database, with the administrator's credentials. */
	readonly url: string;
	/** Drops the database, closing any connection still open to it. */
	drop(): Promise<void>;
}

const LABEL = /^[a-z][a-z0-9_]{0,23}$/;

/** A database, or a copy the test harness made of it (`_w<n>`). */
const FIXTURE_DATABASE = /^strata_[a-z][a-z0-9_]*_(\d+)_[0-9a-f]{12}_test(?:_w\d+)?$/;

const FIXTURE_LOGIN = /^strata_[a-z][a-z0-9_]*_(\d+)_[0-9a-f]{12}_login$/;

function fixtureName(label: string, kind: 'test' | 'login'): string {
	if (!LABEL.test(label)) {
		throw new Error(`Isolated database label "${label}" must match ${LABEL}.`);
	}

	const random = crypto.randomUUID().replaceAll('-', '').slice(0, 12);

	return `strata_${label}_${process.pid}_${random}_${kind}`;
}

/** A name for a database a fixture creates itself: `strata_<label>_<pid>_<random>_test`. */
function databaseName(label: string): string {
	return fixtureName(label, 'test');
}

/** A name for a login a fixture creates, which the sweep drops like its databases. */
function loginName(label: string): string {
	return fixtureName(label, 'login');
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);

		return true;
	} catch (error) {
		// EPERM: the process exists but belongs to another user.
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

let swept: Promise<void> | undefined;

/** The names that match, of those whose creating process has exited. */
function abandoned(names: readonly string[], pattern: RegExp): string[] {
	return names.filter((name) => {
		const pid = Number(pattern.exec(name)?.[1]);

		return Number.isSafeInteger(pid) && pid > 0 && !alive(pid);
	});
}

/** Drops what a process left that exited without dropping it (a killed run). */
function sweepAbandoned(sql: SQL): Promise<void> {
	swept ??= (async () => {
		// Another process may be dropping the same leftover, and a login may still hold rights
		// in a database that is in use: what remains is for a later sweep.
		const drop = async (statement: string) => {
			try {
				await sql.unsafe(statement);
			} catch (error) {
				console.warn(`Left for a later sweep: ${statement}: ${error}`);
			}
		};

		const databases: Array<{ name: string }> = await sql.unsafe(
			"SELECT datname AS name FROM pg_database WHERE datname LIKE 'strata\\_%'",
		);

		for (const name of abandoned(
			databases.map((row) => row.name),
			FIXTURE_DATABASE,
		)) {
			await drop(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
		}

		// After the databases, in which the logins hold their rights.
		const logins: Array<{ name: string }> = await sql.unsafe(
			"SELECT rolname AS name FROM pg_roles WHERE rolname LIKE 'strata\\_%'",
		);

		for (const name of abandoned(
			logins.map((row) => row.name),
			FIXTURE_LOGIN,
		)) {
			await drop(`DROP ROLE IF EXISTS ${name}`);
		}
	})();

	return swept;
}

function administratorUrl(): URL {
	const raw = process.env.MIGRATION_DATABASE_URL;

	if (!raw) {
		throw new Error(
			'Isolated PostgreSQL tests need MIGRATION_DATABASE_URL (see README, "Contributing").',
		);
	}

	return new URL(raw);
}

interface Administrator {
	readonly sql: SQL;
	readonly url: string;
}

let administrator: Administrator | undefined;

function control(): Administrator {
	if (administrator === undefined) {
		const url = administratorUrl();

		const database = url.pathname.slice(1);

		administrator = { sql: new SQL({ url: url.href, database, max: 2 }), url: url.href };
	}

	return administrator;
}

/** For a test that killed a child of its own, which could not drop what it had created. */
async function dropAbandonedPostgres(): Promise<void> {
	swept = undefined;
	await sweepAbandoned(control().sql);
}

/** Creates an empty database for one test. `label` names it in `pg_database` for debugging. */
async function createIsolatedPostgres(label = 'isolated'): Promise<IsolatedPostgres> {
	const name = databaseName(label);

	// A previous app boot may have replaced process.env since the control pool opened.
	const { sql, url: endpoint } = control();

	await sweepAbandoned(sql);
	await sql.unsafe(`CREATE DATABASE ${name} TEMPLATE template0`);
	const url = new URL(endpoint);

	url.pathname = `/${name}`;
	let dropped: Promise<void> | undefined;

	return {
		name,
		url: url.href,
		drop: () => {
			dropped ??= sql.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).then(() => undefined);

			return dropped;
		},
	};
}

/** Observe every cleanup receipt, retaining the exact primary failure when cleanup succeeds. */
function cleanupIsolatedPostgres(
	databases: readonly IsolatedPostgres[],
	primary: { readonly error: unknown },
): Promise<never>;
function cleanupIsolatedPostgres(
	databases: readonly IsolatedPostgres[],
	primary?: { readonly error: unknown },
): Promise<void>;
async function cleanupIsolatedPostgres(
	databases: readonly IsolatedPostgres[],
	primary?: { readonly error: unknown },
): Promise<void> {
	const outcomes = await Promise.allSettled(
		[...new Set(databases)].map((database) => Promise.resolve().then(() => database.drop())),
	);

	const failures: unknown[] = primary ? [primary.error] : [];

	for (const outcome of outcomes) {
		if (outcome.status === 'rejected') {
			failures.push(outcome.reason);
		}
	}

	if (failures.length === 1) {
		throw failures[0];
	}

	if (failures.length > 1) {
		throw new AggregateError(failures, 'Isolated PostgreSQL work and cleanup failed.');
	}
}

/** Wait for every allocation before releasing successful siblings after an allocation failure. */
async function createIsolatedPostgresDatabases<const Labels extends readonly string[]>(
	labels: Labels,
): Promise<{ [Index in keyof Labels]: IsolatedPostgres }> {
	const outcomes = await Promise.allSettled(labels.map((label) => createIsolatedPostgres(label)));

	const databases: IsolatedPostgres[] = [];

	const failures: unknown[] = [];

	for (const outcome of outcomes) {
		if (outcome.status === 'fulfilled') {
			databases.push(outcome.value);
		} else {
			failures.push(outcome.reason);
		}
	}

	if (failures.length) {
		await cleanupIsolatedPostgres(databases, {
			error:
				failures.length === 1
					? failures[0]
					: new AggregateError(failures, 'Isolated PostgreSQL allocation failed.'),
		});
	}

	return databases as { [Index in keyof Labels]: IsolatedPostgres };
}

/** Startup may fail before the database provider ever acquires its cleanup receipt. */
async function startIsolatedPostgresApplication(
	application: Pick<Application, 'start'>,
	databases: readonly IsolatedPostgres[],
): Promise<void> {
	try {
		await application.start();
	} catch (error) {
		await cleanupIsolatedPostgres(databases, { error });
	}
}

/** A setup factory retains its database receipts until it returns a usable owner. */
async function withIsolatedPostgresSetup<T>(
	databases: readonly IsolatedPostgres[],
	setup: () => T | Promise<T>,
): Promise<T> {
	try {
		return await setup();
	} catch (error) {
		return cleanupIsolatedPostgres(databases, { error });
	}
}

/** Runs work with a fresh database and observes cleanup without replacing its primary error. */
async function withIsolatedPostgres<T>(
	work: (database: IsolatedPostgres) => Promise<T>,
	label?: string,
): Promise<T> {
	const database = await createIsolatedPostgres(label);

	let result!: T;

	let primary: { error: unknown } | undefined;

	try {
		result = await work(database);
	} catch (error) {
		primary = { error };
	}

	await cleanupIsolatedPostgres([database], primary);

	return result;
}

/**
 * A provider that hands the database to the application as a resource: stopping the
 * application, by whatever path, drops it. Use it when a test stops the application itself.
 */
function isolatedPostgresProvider(database: IsolatedPostgres): ProviderDefinition {
	return {
		name: `isolated-postgres:${database.name}`,
		setup: async (scope) => {
			await scope.acquire({
				name: `isolated-postgres:${database.name}`,
				open: () => ({ ok: true, value: database }),
				close: (owned) => owned.drop(),
			});
		},
	};
}

/** Connection options for `createDatabaseBindings` that point at an isolated database. */
function isolatedConnection(database: IsolatedPostgres, max = 2) {
	return { url: database.url, max };
}

/**
 * A syntactically valid PostgreSQL connection that is never opened, for tests that override
 * the pool or only inspect declarations.
 */
const UNOPENED_POSTGRES = Object.freeze({
	url: 'postgres://strata@127.0.0.1:1/unopened_test',
});

export type { IsolatedPostgres };
export {
	cleanupIsolatedPostgres,
	createIsolatedPostgres,
	createIsolatedPostgresDatabases,
	databaseName,
	dropAbandonedPostgres,
	isolatedConnection,
	isolatedPostgresProvider,
	loginName,
	startIsolatedPostgresApplication,
	UNOPENED_POSTGRES,
	withIsolatedPostgres,
	withIsolatedPostgresSetup,
};
