import type { OpenOutcome } from '../contracts/application';
import { CORE_EXECUTION_CONTEXT_TOKEN } from '../contracts/executionContext';
import { CORE_EXECUTION_OPERATIONS_TOKEN } from '../contracts/executionOperations';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '../contracts/executionOwnership';
import { resourceService, service, type ServiceDeclaration } from '../contracts/services';
import { assertServiceToken, createServiceToken, serviceTokenKey } from '../contracts/token';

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

function invalid(): never {
	throw new PersistenceError('DATABASE_CONFIG_INVALID');
}

function record(input: unknown, allowed?: readonly string[]): Record<string, unknown> {
	if (input === null || typeof input !== 'object' || Array.isArray(input)) {
		return invalid();
	}

	const prototype = Object.getPrototypeOf(input);

	if (prototype !== Object.prototype && prototype !== null) {
		return invalid();
	}

	const result: Record<string, unknown> = Object.create(null);

	for (const key of Reflect.ownKeys(input)) {
		if (typeof key !== 'string' || (allowed && !allowed.includes(key))) {
			return invalid();
		}

		const descriptor = Object.getOwnPropertyDescriptor(input, key);

		if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
			return invalid();
		}

		result[key] = descriptor.value;
	}

	return result;
}

function nonempty(value: unknown): asserts value is string {
	if (typeof value !== 'string' || value.trim().length === 0) {
		invalid();
	}
}

function poolSize(value: unknown): number | undefined {
	if (value === undefined) {
		return undefined;
	}

	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
		return invalid();
	}

	return value;
}

function duration(value: unknown): number | undefined {
	if (value === undefined) {
		return undefined;
	}

	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
		return invalid();
	}

	return value;
}

/** Only these keys make a connection; any other key, such as `driver`, is refused. */
const CONNECTION_KEYS: readonly string[] = Object.freeze([
	'url',
	'max',
	'idleTimeout',
	'maxLifetime',
	'connectionTimeout',
	'poolTimeout',
]);

function connectionOptions(input: unknown): DatabaseConnectionOptions {
	const all = record(input, CONNECTION_KEYS);

	const { url } = all;

	nonempty(url);
	try {
		const parsed = new URL(url);

		if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
			return invalid();
		}
	} catch {
		return invalid();
	}

	// Undefined optional settings are dropped, so only configured keys are copied.
	const max = poolSize(all.max);

	const pool = { url, ...(max === undefined ? {} : { max }) };

	const idleTimeout = duration(all.idleTimeout);

	const maxLifetime = duration(all.maxLifetime);

	const connectionTimeout = duration(all.connectionTimeout);

	const poolTimeout = duration(all.poolTimeout);

	if (poolTimeout !== undefined && (poolTimeout < 0.001 || poolTimeout * 1000 > 2_147_483_647)) {
		return invalid();
	}

	return {
		...pool,
		...(idleTimeout === undefined ? {} : { idleTimeout }),
		...(maxLifetime === undefined ? {} : { maxLifetime }),
		...(connectionTimeout === undefined ? {} : { connectionTimeout }),
		...(poolTimeout === undefined ? {} : { poolTimeout }),
	};
}

function snapshotDatabaseDefinition(input: DatabaseDefinition): DatabaseDefinition {
	const definition = record(input, [
		'main',
		'operations',
		'models',
		'modelEffects',
		'preparation',
		'accountEmails',
		'fieldKeys',
	]);

	// Plain, deeply frozen config snapshot (as copyApplicationConfig would produce). Every
	// field was already validated as a primitive by connectionOptions.
	const snapshot = (options: unknown) => Object.freeze({ ...connectionOptions(options) });

	const main = snapshot(definition.main);

	const operations = input.operations;

	if (operations === undefined) {
		return Object.freeze({ main });
	}

	const value = record(operations, ['connection', 'token']);

	assertServiceToken(value.token);

	const tokenKey = serviceTokenKey(value.token);

	if (
		[
			DATABASE_SESSION_TOKEN,
			DATABASE_MANAGER_TOKEN,
			OPERATIONS_DATABASE_MANAGER_TOKEN,
			DATABASE_OWNERSHIP_TOKEN,
			CORE_EXECUTION_CONTEXT_TOKEN,
			CORE_EXECUTION_OPERATIONS_TOKEN,
			CORE_EXECUTION_OWNERSHIP_TOKEN,
		].some((token) => serviceTokenKey(token) === tokenKey)
	) {
		invalid();
	}

	return Object.freeze({
		main,
		operations: Object.freeze({
			connection: snapshot(value.connection),
			token: operations.token,
		}),
	});
}

async function openPool(options: DatabaseConnectionOptions): Promise<OpenOutcome<RawPool>> {
	return { ok: true, value: await createRawPostgresPool(options) };
}

/** Every configured pool has its own declaration and journal acquisition. */
function createDatabaseBindings(definition: DatabaseDefinition): readonly ServiceDeclaration[] {
	const snapshot = snapshotDatabaseDefinition(definition);

	const registrySnapshot = snapshotRegistry(definition.models, definition.modelEffects);

	const preparation = definition.preparation ?? [];

	if (!Array.isArray(preparation)) {
		invalid();
	}

	const preparationTokens = Array.from({ length: preparation.length }, (_, index) => {
		const descriptor = Object.getOwnPropertyDescriptor(preparation, String(index));

		if (!descriptor || !('value' in descriptor)) {
			return invalid();
		}

		assertServiceToken(descriptor.value);

		return descriptor.value;
	});

	const preparedToken = createServiceToken<PreparedRegistry>('core.database.registry');

	const { operations } = snapshot;

	const configured: Record<string, DatabaseConnectionOptions> = {
		main: snapshot.main,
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
				open: () => openPool(options),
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
				...preparationTokens,
			] as const,
			create: (ownership, ...values) =>
				prepareRegistry(
					registrySnapshot,
					values.slice(0, registrySnapshot.dependencies.length),
					ownership.app,
					definition.accountEmails,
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
					invalid();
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
