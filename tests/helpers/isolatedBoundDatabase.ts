import type { ServiceToken } from '#core/contracts/token';
import type { DatabaseSession } from '#core/database/session';

import type { DatabaseDefinition } from '../../src/core/database/driverPorts';

import {
	type BoundDatabaseFixture,
	type DatabaseInvocation,
	withBoundDatabase,
} from './boundTableHarness';
import { defined } from './defined';
import {
	cleanupIsolatedPostgres,
	createIsolatedPostgresDatabases,
	isolatedConnection,
} from './isolatedPostgres';

type IsolatedBoundFixture = Omit<BoundDatabaseFixture, 'definition'> & {
	/** The definition without its pools: each gets its own database. */
	readonly definition: Omit<DatabaseDefinition, 'main' | 'operations'>;
	/** Adds an operations pool under this token, on a database of its own. */
	readonly operations?: ServiceToken<DatabaseSession>;
};

/**
 * Runs `work` against a bound database whose pools are throwaway PostgreSQL databases. The
 * application is stopped, closing its pools, before the databases drop.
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
	const { operations } = fixture;

	const databases = await createIsolatedPostgresDatabases(operations ? [label, label] : [label]);

	let result!: T;

	let primary: { error: unknown } | undefined;

	try {
		result = await withBoundDatabase(
			{
				...fixture,
				definition: {
					...fixture.definition,
					main: isolatedConnection(defined(databases[0])),
					...(operations
						? {
								operations: {
									connection: isolatedConnection(defined(databases[1])),
									token: operations,
								},
							}
						: {}),
				},
			},
			work,
		);
	} catch (error) {
		primary = { error };
	}
	await cleanupIsolatedPostgres(databases, primary);

	return result;
}

export { withIsolatedBoundDatabase };
