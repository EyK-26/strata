import type { DatabaseSession } from '@getstrata/core/database/session';

import type { DatabaseDefinition } from '../../src/core/database/driverPorts';

import {
	type BoundDatabaseFixture,
	type DatabaseInvocation,
	withBoundDatabase,
} from './boundRepositoryHarness';
import { defined } from './defined';
import { createIsolatedPostgres, isolatedConnection } from './isolatedPostgres';

type IsolatedBoundFixture = Omit<BoundDatabaseFixture, 'definition'> & {
	/**
	 * The definition; its `connections` are replaced, each connection name getting its own
	 * database.
	 */
	readonly definition: Omit<DatabaseDefinition, 'connections'> &
		Partial<Pick<DatabaseDefinition, 'connections'>>;
	/** Further connection names, each backed by its own isolated database. */
	readonly extraConnections?: readonly string[];
};

/**
 * Runs `work` against a bound database whose default connection (and any `extraConnections`)
 * is a throwaway PostgreSQL database, the counterpart of the `:memory:` SQLite connections
 * these tests used. The application is stopped, closing its pools, before the databases drop.
 */
async function withIsolatedBoundDatabase<T>(
	label: string,
	fixture: IsolatedBoundFixture,
	work: (
		database: DatabaseSession,
		invoke: DatabaseInvocation,
		policy: Parameters<Parameters<typeof withBoundDatabase>[1]>[2],
	) => T | Promise<T>,
): Promise<T> {
	const names = [fixture.definition.default, ...(fixture.extraConnections ?? [])];

	const databases = await Promise.all(names.map(() => createIsolatedPostgres(label)));

	try {
		return await withBoundDatabase(
			{
				...fixture,
				definition: {
					...fixture.definition,
					connections: Object.fromEntries(
						names.map((name, index) => [name, isolatedConnection(defined(databases[index]))]),
					),
				},
			},
			work,
		);
	} finally {
		await Promise.all(databases.map((database) => database.drop()));
	}
}

export { withIsolatedBoundDatabase };
