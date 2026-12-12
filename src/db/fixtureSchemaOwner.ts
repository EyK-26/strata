import { createPersistenceInvocation } from '../bootstrap/persistenceInvocation';
import { createDatabaseBindings } from '../core/database/bindings';
import { runWithSqlDialect } from '../core/database/dialect';
import type { MigrationDatabase } from '../core/database/migrations/types';
import { isProductionEnv } from '../core/runtime/appEnv';
import { createApplication } from '../core/runtime/application';

export interface FixtureSchemaOptions {
	databaseUrl?: string;
	/** The environment to read. Defaults to the process environment. */
	env?: Readonly<Record<string, string | undefined>>;
}

export const FIXTURE_SCHEMA_LOCK_KEY = 42_424_242;

/** `test` or `testing`, alone or after an underscore: `bun_testing_test`, `app_test`. */
const TEST_DATABASE_NAME = /^(?:.+_)?(?:test|testing)$/i;

function invalidUrl(): Error {
	return new Error('Fixture DATABASE_URL must be a PostgreSQL database URL.');
}

function databaseName(parsed: URL): string {
	let name: string;

	try {
		name = decodeURIComponent(parsed.pathname.slice(1));
	} catch {
		throw invalidUrl();
	}

	if (!name || name.includes('/')) {
		throw invalidUrl();
	}

	return name;
}

/** One TCP host: a name, an IPv4 address or a bracketed IPv6 address. No lists, no sockets. */
const PLAIN_HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])$/;

/**
 * The URL the driver receives, rebuilt from the parts that were checked. The driver reads more
 * than the path (`?dbname=` in any case replaces the database, `?user=` the role, a host list
 * or socket path the server), so nothing it could read differently is passed on. Only
 * `sslmode` survives from the query.
 */
function canonicalUrl(parsed: URL, name: string): string {
	if (!PLAIN_HOST.test(parsed.hostname)) {
		throw new Error('Fixture DATABASE_URL must name one host.');
	}

	const parameters = [...parsed.searchParams];

	const [sslmode, ...others] = parameters;

	if (others.length > 0 || (sslmode !== undefined && sslmode[0].toLowerCase() !== 'sslmode')) {
		throw new Error('Fixture DATABASE_URL accepts no query parameters other than sslmode.');
	}

	const canonical = new URL(parsed.href);

	canonical.pathname = `/${encodeURIComponent(name)}`;
	canonical.search = sslmode ? `?sslmode=${encodeURIComponent(sslmode[1])}` : '';
	canonical.hash = '';

	return canonical.href;
}

/**
 * The fixture database every fixture command (fresh, migrate, rollback, seed) writes to, checked
 * before any connection: never in production, and only a database whose own name marks it as a
 * test database. `STRATA_ALLOW_TEST_DB_RESET=1` lifts the name rule, not the production one.
 * Returns the canonical URL to connect with, never the input string.
 */
export function fixtureDatabaseUrl(options: FixtureSchemaOptions = {}): string {
	const env = options.env ?? process.env;

	if (isProductionEnv(env)) {
		throw new Error(
			'Framework fixture commands are disabled outside development/test environments.',
		);
	}

	const value = (options.databaseUrl ?? env.DATABASE_URL)?.trim();

	if (!value) {
		throw new Error('Fixture DATABASE_URL is required.');
	}

	let parsed: URL;

	try {
		parsed = new URL(value);
	} catch {
		throw invalidUrl();
	}

	if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
		throw invalidUrl();
	}

	const name = databaseName(parsed);

	if (env.STRATA_ALLOW_TEST_DB_RESET !== '1' && !TEST_DATABASE_NAME.test(name)) {
		throw new Error(
			`Refusing fixture database "${name}": its name must be test or testing, or end in _test or _testing. Set STRATA_ALLOW_TEST_DB_RESET=1 to override.`,
		);
	}

	return canonicalUrl(parsed, name);
}

/** One canonical pinned PostgreSQL transaction owns schema, history and optional seed rows. */
export async function withFixtureSchema<T>(
	work: (database: MigrationDatabase) => Promise<T>,
	options: FixtureSchemaOptions = {},
): Promise<T> {
	const url = fixtureDatabaseUrl(options);

	const application = createApplication({
		providers: [],
		services: createDatabaseBindings({
			default: 'main',
			connections: { main: { driver: 'pgsql', url } },
		}),
	});

	const invoke = createPersistenceInvocation(application, 'main');

	const failures: unknown[] = [];

	let result!: T;

	try {
		await application.start();
		result = await runWithSqlDialect('pgsql', () =>
			invoke(
				{ kind: 'command', actor: { kind: 'system', policy: 'fixture.schema-command' } },
				({ database, policy }) =>
					policy.run(database, { kind: 'bypass' }, async (selected) => {
						await selected.execute({
							text: 'SELECT pg_advisory_xact_lock($1)',
							params: [FIXTURE_SCHEMA_LOCK_KEY],
						});
						const executor: MigrationDatabase = {
							unsafe: async <Row>(text: string, params: readonly unknown[] = []) => [
								...(await selected.execute<Row>({ text, params })),
							],
						};

						return work(executor);
					}),
			),
		);
	} catch (error) {
		failures.push(error);
	}
	try {
		const stopped = await application.stop({ reason: 'fixture schema command complete' });

		if (!stopped.successful) {
			failures.push(new Error('Fixture schema owner cleanup failed.', { cause: stopped }));
		}
	} catch (error) {
		failures.push(error);
	}

	if (failures.length === 1) {
		throw failures[0];
	}

	if (failures.length > 1) {
		throw new AggregateError(failures, 'Fixture schema command and cleanup failed.');
	}

	return result;
}
