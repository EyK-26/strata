/** The database of one generated application, with the logins it is served with. */
import { createIsolatedPostgres } from './isolatedPostgres';
import { createOperationsRole } from './operationsRole';

/**
 * A database that is dropped, with its operations login, when `stack` is disposed. The runtime
 * URL carries the restricted login of `APP_DATABASE_URL`; with workspaces the application gets an
 * operations login of its own, granted before its migrations create their tables.
 */
async function createFixtureDatabase(
	stack: AsyncDisposableStack,
	label: string,
	workspaces = false,
) {
	const restricted = process.env.RLS_TEST_DATABASE_URL ?? process.env.APP_DATABASE_URL;

	if (!restricted) {
		throw new Error('Generated applications need the restricted runtime Postgres URL.');
	}

	let operations: Awaited<ReturnType<typeof createOperationsRole>> | undefined;

	// Registered before the database, so that the login is dropped after it.
	stack.defer(() => operations?.drop());

	const database = await createIsolatedPostgres(label);

	stack.defer(() => database.drop());

	const at = (login: string) => {
		const url = new URL(login);

		url.pathname = `/${database.name}`;

		return url.href;
	};

	if (workspaces) {
		operations = await createOperationsRole(database.url);
	}

	return {
		name: database.name,
		migrationUrl: database.url,
		runtimeUrl: at(restricted),
		operationsUrl: operations?.url,
	};
}

export { createFixtureDatabase };
