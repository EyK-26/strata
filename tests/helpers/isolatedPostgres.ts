import type { ProviderDefinition } from '@getstrata/core/contracts/application';
/**
 * A throwaway PostgreSQL database per test, the PostgreSQL counterpart of `:memory:`.
 *
 * Each database is created from `template0` on the server that `MIGRATION_DATABASE_URL` (or
 * `DATABASE_URL`) names, and its name ends in `_test`. Call `drop()`, use
 * `withIsolatedPostgres`, or tie it to an application with `isolatedPostgresProvider`. A
 * database whose creating process died (a killed child) is dropped by the next process that
 * creates one.
 */
import { SQL } from 'bun';

interface IsolatedPostgres {
	/** The database's name: `strata_<label>_<creator pid>_<random>_test`. */
	readonly name: string;
	/** A URL for the database, with the administrator's credentials. */
	readonly url: string;
	/** Drops the database, closing any connection still open to it. */
	drop(): Promise<void>;
}

const LABEL = /^[a-z][a-z0-9_]{0,23}$/;

/** Names this helper creates; the creator's PID lets a later run drop what a killed one left. */
const ISOLATED_NAME = /^strata_[a-z][a-z0-9_]*_(\d+)_[0-9a-f]{12}_test$/;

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

/** Drops databases whose creating process has exited without dropping them (a killed child). */
function sweepAbandoned(sql: SQL): Promise<void> {
	swept ??= (async () => {
		const rows: Array<{ datname: string }> = await sql.unsafe(
			"SELECT datname FROM pg_database WHERE datname LIKE 'strata\\_%\\_test'",
		);

		for (const { datname } of rows) {
			const pid = Number(ISOLATED_NAME.exec(datname)?.[1]);

			if (Number.isSafeInteger(pid) && pid > 0 && !alive(pid)) {
				await sql.unsafe(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`);
			}
		}
	})();

	return swept;
}

function administratorUrl(): URL {
	const raw = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;

	if (!raw) {
		throw new Error(
			'Isolated PostgreSQL tests need MIGRATION_DATABASE_URL or DATABASE_URL (see README, "Contributing").',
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

/** Creates an empty database for one test. `label` names it in `pg_database` for debugging. */
async function createIsolatedPostgres(label = 'isolated'): Promise<IsolatedPostgres> {
	if (!LABEL.test(label)) {
		throw new Error(`Isolated database label "${label}" must match ${LABEL}.`);
	}

	const random = crypto.randomUUID().replaceAll('-', '').slice(0, 12);

	const name = `strata_${label}_${process.pid}_${random}_test`;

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

/** Runs `work` with a fresh database and drops it afterwards, whether `work` fails or not. */
async function withIsolatedPostgres<T>(
	work: (database: IsolatedPostgres) => Promise<T>,
	label?: string,
): Promise<T> {
	const database = await createIsolatedPostgres(label);

	try {
		return await work(database);
	} finally {
		await database.drop();
	}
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
	return { driver: 'pgsql' as const, url: database.url, max };
}

/**
 * A syntactically valid PostgreSQL connection that is never opened, for tests that override
 * the pool or only inspect declarations.
 */
const UNOPENED_POSTGRES = Object.freeze({
	driver: 'pgsql' as const,
	url: 'postgres://strata@127.0.0.1:1/unopened_test',
});

export type { IsolatedPostgres };
export {
	createIsolatedPostgres,
	isolatedConnection,
	isolatedPostgresProvider,
	UNOPENED_POSTGRES,
	withIsolatedPostgres,
};
