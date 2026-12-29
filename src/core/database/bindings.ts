import type { OpenOutcome } from '../contracts/application';
import { CORE_EXECUTION_CONTEXT_TOKEN } from '../contracts/executionContext';
import { CORE_EXECUTION_OPERATIONS_TOKEN } from '../contracts/executionOperations';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '../contracts/executionOwnership';
import { resourceService, service, type ServiceDeclaration } from '../contracts/services';
import { createServiceToken } from '../contracts/token';

import type { DatabaseConnectionOptions, DatabaseDefinition, RawPool } from './driverPorts';
import { PersistenceError } from './errors';
import { DatabaseManager } from './manager';
import { type PreparedRegistry, prepareRegistry, snapshotRegistry } from './modelRegistry';
import { createDatabaseOwnership, DATABASE_OWNERSHIP_TOKEN } from './ormInternal';
import { createRawPostgresPool } from './rawPostgres';
import { createDatabaseSession } from './sessionFactory';
import {
	DATABASE_MANAGER_TOKEN,
	DATABASE_POOL_METRICS_TOKEN,
	DATABASE_SESSION_TOKEN,
	OPERATIONS_DATABASE_MANAGER_TOKEN,
} from './tokens';

/** Every configured pool has its own declaration and journal acquisition. */
function createDatabaseBindings(definition: DatabaseDefinition): readonly ServiceDeclaration[] {
	const registrySnapshot = snapshotRegistry(definition.models, definition.modelEffects);

	const preparation = definition.preparation ?? [];

	const preparedToken = createServiceToken<PreparedRegistry>('core.database.registry');

	const { operations } = definition;

	const configured: Record<string, DatabaseConnectionOptions> = {
		main: definition.main,
		...(operations ? { operations: operations.connection } : {}),
	};

	const entries = Object.entries(configured).map(([name, options]) => ({
		name,
		options,
		token: createServiceToken<RawPool>(`core.database.pool.${name}`),
	}));

	const poolTokens = entries.map((entry) => entry.token);

	const declarations: ServiceDeclaration[] = entries.map(({ name, options, token }) =>
		resourceService(token, {
			lifetime: 'application',
			dependencies: [preparedToken] as const,
			create: () => ({
				name: `core.database.pool.${name}`,
				open: async (): Promise<OpenOutcome<RawPool>> => ({
					ok: true,
					value: await createRawPostgresPool(options),
				}),
				close: (pool) => pool.close(),
			}),
		}),
	);

	declarations.unshift(
		service(DATABASE_OWNERSHIP_TOKEN, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () => createDatabaseOwnership(configured),
		}),
		service(preparedToken, {
			lifetime: 'application',
			dependencies: [
				DATABASE_OWNERSHIP_TOKEN,
				...registrySnapshot.dependencies,
				...preparation,
			] as const,
			create: (ownership, ...values) =>
				prepareRegistry(
					registrySnapshot,
					values.slice(0, registrySnapshot.dependencies.length),
					ownership.app,
					definition.accounts,
					definition.fieldKeys,
				),
		}),
	);
	declarations.push(
		service(DATABASE_MANAGER_TOKEN, {
			lifetime: 'application',
			dependencies: [DATABASE_OWNERSHIP_TOKEN, ...poolTokens] as const,
			create: (ownership, ...pools) => {
				// Two declarations of one native pool would hand one login to both sessions.
				if (new Set(pools).size !== pools.length) {
					throw new PersistenceError('DATABASE_CONFIG_INVALID');
				}

				// `pools` holds exactly one resolved pool per entry, `main` first.
				return new DatabaseManager(pools[0] as RawPool, 'main', ownership);
			},
		}),
	);
	declarations.push(
		service(DATABASE_POOL_METRICS_TOKEN, {
			lifetime: 'application',
			dependencies: poolTokens,
			create: (...pools) =>
				Object.freeze({
					snapshot: () =>
						entries.map(({ name }, index) => {
							const metrics = pools[index]?.metrics;

							if (!metrics) {
								throw new Error('Configured database pool does not expose metrics.');
							}

							return { connection: name, ...metrics.snapshot() };
						}),
				}),
		}),
		service(DATABASE_SESSION_TOKEN, {
			lifetime: 'execution',
			dependencies: [
				DATABASE_MANAGER_TOKEN,
				preparedToken,
				CORE_EXECUTION_CONTEXT_TOKEN,
				CORE_EXECUTION_OPERATIONS_TOKEN,
				CORE_EXECUTION_OWNERSHIP_TOKEN,
			] as const,
			create: (manager, prepared, context, operations, ownership) =>
				createDatabaseSession(manager, context, operations, ownership, prepared),
		}),
	);

	const isolated = entries[1];

	if (operations && isolated) {
		declarations.push(
			service(OPERATIONS_DATABASE_MANAGER_TOKEN, {
				lifetime: 'application',
				// The ordinary manager validates that no public/private resources alias.
				dependencies: [DATABASE_MANAGER_TOKEN, DATABASE_OWNERSHIP_TOKEN, isolated.token] as const,
				create: (_ordinary, ownership, pool) => new DatabaseManager(pool, 'operations', ownership),
			}),
			service(operations.token, {
				lifetime: 'execution',
				dependencies: [
					OPERATIONS_DATABASE_MANAGER_TOKEN,
					preparedToken,
					CORE_EXECUTION_CONTEXT_TOKEN,
					CORE_EXECUTION_OPERATIONS_TOKEN,
					CORE_EXECUTION_OWNERSHIP_TOKEN,
				] as const,
				create: (manager, prepared, context, execution, ownership) =>
					createDatabaseSession(manager, context, execution, ownership, prepared, false),
			}),
		);
	}

	return Object.freeze(declarations);
}

export type { DatabaseConnectionOptions, DatabaseDefinition };
export { createDatabaseBindings };
