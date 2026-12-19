import { connectionIdentity } from './operationsDatabase';

type Environment = Readonly<Record<string, string | undefined>>;

/** Treat local aliases as a conflict even when the network could resolve them differently. */
function conflictHost(host: string): string {
	const hostname = host.replace(/\.$/, '');

	return ['localhost', '127.0.0.1', '[::1]', '[::ffff:7f00:1]'].includes(hostname)
		? 'localhost'
		: hostname;
}

/** Compare server and database independently of credentials and URL spelling. */
export function assertTestDatabaseTargets(
	input: Environment,
	runtime: string,
	migration?: string,
	operations?: string,
	source = '',
): void {
	const test = connectionIdentity(runtime, 'TEST_DATABASE_URL');

	for (const [setting, url] of [
		['TEST_MIGRATION_DATABASE_URL', migration],
		['TEST_OPERATIONS_DATABASE_URL', operations],
	] as const) {
		if (url && connectionIdentity(url, setting).target !== test.target) {
			throw new Error(
				`All TEST_* connections must target the same test database. Check ${setting}.`,
			);
		}
	}

	for (const key of [
		'DATABASE_URL',
		'APP_DATABASE_URL',
		'MIGRATION_DATABASE_URL',
		'OPERATIONS_DATABASE_URL',
	]) {
		const url = input[key]?.trim();

		if (url) {
			const application = connectionIdentity(url, key);

			if (
				application.port === test.port &&
				application.database === test.database &&
				conflictHost(application.host) === conflictHost(test.host)
			) {
				throw new Error(`The test database must be separate from ${source}${key}.`);
			}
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
): void {
	const expected = connectionIdentity(testUrl, 'TEST_DATABASE_URL');

	const actual = connectionIdentity(runtimeUrl, 'The resolved runtime database');

	if (actual.target !== expected.target || actual.role !== expected.role) {
		throw new Error('The application database resolver must use TEST_DATABASE_URL during tests.');
	}

	assertTestDatabaseTargets(defaults, testUrl, undefined, undefined, 'the application default ');
}
