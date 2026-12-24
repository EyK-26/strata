import {
	assertPostgresApplicationDatabase,
	resolvePostgresAdminUrl,
} from '@getstrata/core/tenant/enableTenantRls';

import { connectionIdentity } from './operationsDatabase';

type Environment = Readonly<Record<string, string | undefined>>;

/** Loopback and unspecified addresses, as the URL parser writes them. */
const LOCAL_HOST =
	/^(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\]|\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\])$/;

/** Treat local aliases as a conflict even when the network could resolve them differently. */
function conflictHost(host: string): string {
	// An encoded directory is a Unix socket on this machine.
	if (host.toLowerCase().startsWith('%2f')) {
		return 'localhost';
	}

	// A PostgreSQL or Redis URL keeps the spelling; the HTTP parser reads every IP notation.
	const hostname = new URL(`http://${host}`).hostname.replace(/\.$/, '');

	return LOCAL_HOST.test(hostname) ? 'localhost' : hostname;
}

function sameTarget(
	left: ReturnType<typeof connectionIdentity>,
	right: ReturnType<typeof connectionIdentity>,
) {
	return (
		left.port === right.port &&
		left.database === right.database &&
		conflictHost(left.host) === conflictHost(right.host)
	);
}

/** Compare actual runtime and administrative destinations, independently of login credentials. */
export function assertTestDatabaseTargets(
	input: Environment,
	runtime: string,
	migration?: string,
	operations?: string,
	source = '',
): void {
	const test = connectionIdentity(runtime, 'TEST_DATABASE_URL');

	assertPostgresApplicationDatabase(test.database);

	// Explicit test connections must select one isolated database. Application administrative
	// URLs may name a maintenance database; their effective destination is checked below.
	if (
		migration &&
		!sameTarget(connectionIdentity(migration, 'TEST_MIGRATION_DATABASE_URL'), test)
	) {
		throw new Error(
			'All TEST_* connections must target the same test database. Check TEST_MIGRATION_DATABASE_URL.',
		);
	}

	if (
		operations &&
		!sameTarget(connectionIdentity(operations, 'TEST_OPERATIONS_DATABASE_URL'), test)
	) {
		throw new Error(
			'All TEST_* connections must target the same test database. Check TEST_OPERATIONS_DATABASE_URL.',
		);
	}

	const targets: Array<readonly [string, string]> = [];

	for (const key of [
		'DATABASE_URL',
		'APP_DATABASE_URL',
		'MIGRATION_DATABASE_URL',
		'OPERATIONS_DATABASE_URL',
	]) {
		const url = input[key]?.trim();

		if (url) {
			targets.push([key, url]);
		}
	}

	const applicationRuntime = input.APP_DATABASE_URL?.trim() || input.DATABASE_URL?.trim();

	if (applicationRuntime) {
		targets.push([
			'MIGRATION_DATABASE_URL',
			resolvePostgresAdminUrl(applicationRuntime, input.MIGRATION_DATABASE_URL),
		]);
	}

	for (const [key, url] of targets) {
		const application = connectionIdentity(url, key);

		if (sameTarget(application, test)) {
			throw new Error(`The test database must be separate from ${source}${key}.`);
		}
	}
}

/** Guard the effective connection after an application-owned database resolver runs. */
export function selectedTestDatabase(environment: Environment): string | undefined {
	const testUrl = environment.TEST_DATABASE_URL?.trim();

	// Both migrate --test and testEnvironment set these values together.
	return environment.APP_ENV === 'test' && environment.APP_DATABASE_URL === testUrl
		? testUrl || undefined
		: undefined;
}

export function assertResolvedTestDatabase(
	testUrl: string,
	runtimeUrl: string,
	defaults: Environment,
	environment: Environment = {},
): void {
	const expected = connectionIdentity(testUrl, 'TEST_DATABASE_URL');

	const actual = connectionIdentity(runtimeUrl, 'The resolved runtime database');

	if (!sameTarget(actual, expected) || actual.role !== expected.role) {
		throw new Error('The application database resolver must use TEST_DATABASE_URL during tests.');
	}

	const migration = environment.MIGRATION_DATABASE_URL?.trim();

	if (migration) {
		const expectedAdmin = connectionIdentity(
			resolvePostgresAdminUrl(testUrl, environment.TEST_MIGRATION_DATABASE_URL),
			'TEST_MIGRATION_DATABASE_URL',
		);

		const actualAdmin = connectionIdentity(
			resolvePostgresAdminUrl(runtimeUrl, migration),
			'MIGRATION_DATABASE_URL',
		);

		if (!sameTarget(actualAdmin, expectedAdmin) || actualAdmin.role !== expectedAdmin.role) {
			throw new Error('Test migrations must use TEST_MIGRATION_DATABASE_URL.');
		}
	}

	assertTestDatabaseTargets(
		defaults,
		testUrl,
		environment.TEST_MIGRATION_DATABASE_URL,
		environment.OPERATIONS_DATABASE_URL,
		'the application default ',
	);
}

function redisEndpoint(value: string, setting: string): string {
	try {
		const url = new URL(value);

		if (!['redis:', 'rediss:'].includes(url.protocol) || !url.hostname || url.search || url.hash) {
			throw new Error('Invalid URL.');
		}

		return JSON.stringify([conflictHost(url.hostname), Number(url.port || 6379)]);
	} catch {
		throw new TypeError(`${setting} must be a Redis URL with an explicit host.`);
	}
}

export function assertSeparateTestRedis(test: string, application?: string): void {
	const target = redisEndpoint(test, 'TEST_REDIS_URL');

	if (application?.trim() && redisEndpoint(application.trim(), 'REDIS_URL') === target) {
		throw new Error('TEST_REDIS_URL must use a separate Redis server from REDIS_URL.');
	}
}
