import { CORE_EXECUTION_CONTEXT_TOKEN } from '@getstrata/core/contracts/executionContext';
import { CORE_EXECUTION_OPERATIONS_TOKEN } from '@getstrata/core/contracts/executionOperations';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '@getstrata/core/contracts/executionOwnership';
import {
	resourceService,
	service,
	type ServiceDeclaration,
} from '@getstrata/core/contracts/services';
import {
	assertServiceToken,
	createServiceToken,
	serviceTokenKey,
} from '@getstrata/core/contracts/token';
import { PersistenceError } from '@getstrata/core/database/errors';
import {
	DATABASE_MANAGER_TOKEN,
	DATABASE_POOL_METRICS_TOKEN,
	DATABASE_SESSION_TOKEN,
} from '@getstrata/core/database/tokens';

import { createDatabaseOwnership, DATABASE_OWNERSHIP_TOKEN } from '#strata-orm-internal';

import type { OpenOutcome } from '../contracts/application';

import type { DatabaseConnectionOptions, DatabaseDefinition, RawPool } from './driverPorts';
import { DatabaseManager } from './manager';
import { type PreparedRegistry, prepareRegistry, snapshotRegistry } from './modelRegistry';
import { createRawPostgresPool } from './rawPostgres';
import { createDatabaseSession } from './sessionFactory';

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

function connectionOptions(input: unknown): DatabaseConnectionOptions {
	const all = record(input);

	if (all.driver === 'sqlite') {
		throw new PersistenceError('DATABASE_CONFIG_INVALID', {
			cause: new TypeError('SQLite is no longer supported; Strata requires PostgreSQL.'),
		});
	}

	if (all.driver !== 'pgsql') {
		return invalid();
	}

	const allowed = [
		'driver',
		'url',
		'max',
		'idleTimeout',
		'maxLifetime',
		'connectionTimeout',
		'poolTimeout',
	];

	if (Object.keys(all).some((key) => !allowed.includes(key))) {
		invalid();
	}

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
		driver: 'pgsql',
		...pool,
		...(idleTimeout === undefined ? {} : { idleTimeout }),
		...(maxLifetime === undefined ? {} : { maxLifetime }),
		...(connectionTimeout === undefined ? {} : { connectionTimeout }),
		...(poolTimeout === undefined ? {} : { poolTimeout }),
	};
}

function snapshotDatabaseDefinition(input: DatabaseDefinition): DatabaseDefinition {
	const definition = record(input, [
		'default',
		'connections',
		'isolated',
		'repositories',
		'models',
		'repositoryEffects',
		'preparation',
	]);

	nonempty(definition.default);
	const connections = record(definition.connections);

	// Plain, deeply frozen config snapshot (as copyApplicationConfig would produce). Every
	// field was already validated as a primitive by connectionOptions.
	const copied: Record<string, DatabaseConnectionOptions> = {};

	for (const [name, options] of Object.entries(connections)) {
		nonempty(name);
		// Defined, not assigned, so a connection named "__proto__" stays an own data key.
		Object.defineProperty(copied, name, {
			value: Object.freeze({ ...connectionOptions(options) }),
			enumerable: true,
		});
	}

	if (!Object.hasOwn(copied, definition.default)) {
		invalid();
	}

	let isolated: DatabaseDefinition['isolated'];

	const isolatedInput = input.isolated;

	if (isolatedInput !== undefined) {
		const value = record(isolatedInput, ['connection', 'token']);

		nonempty(value.connection);
		assertServiceToken(value.token);

		const tokenKey = serviceTokenKey(value.token);

		if (
			value.connection === definition.default ||
			!Object.hasOwn(copied, value.connection) ||
			[
				DATABASE_SESSION_TOKEN,
				DATABASE_MANAGER_TOKEN,
				DATABASE_OWNERSHIP_TOKEN,
				CORE_EXECUTION_CONTEXT_TOKEN,
				CORE_EXECUTION_OPERATIONS_TOKEN,
				CORE_EXECUTION_OWNERSHIP_TOKEN,
			].some((token) => serviceTokenKey(token) === tokenKey)
		) {
			invalid();
		}

		isolated = Object.freeze({ connection: value.connection, token: isolatedInput.token });
	}

	return Object.freeze({
		default: definition.default,
		connections: Object.freeze(copied),
		...(isolated === undefined ? {} : { isolated }),
	});
}

async function openPool(options: DatabaseConnectionOptions): Promise<OpenOutcome<RawPool>> {
	return { ok: true, value: await createRawPostgresPool(options) };
}

/** Every configured pool has its own declaration and journal acquisition. */
function createDatabaseBindings(definition: DatabaseDefinition): readonly ServiceDeclaration[] {
	const snapshot = snapshotDatabaseDefinition(definition);

	const registrySnapshot = snapshotRegistry(
		definition.repositories,
		definition.models,
		definition.repositoryEffects,
	);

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

	const entries = Object.entries(snapshot.connections).map(([name, options]) => ({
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
			create: () => createDatabaseOwnership(snapshot.connections),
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
				),
		}),
	);
	declarations.push(
		service(DATABASE_MANAGER_TOKEN, {
			lifetime: 'application',
			dependencies: [DATABASE_OWNERSHIP_TOKEN, ...poolTokens] as const,
			create: (ownership, ...pools) => {
				// Check the complete resource set before splitting access into disjoint managers.
				if (snapshot.isolated && new Set(pools).size !== pools.length) {
					invalid();
				}

				return new DatabaseManager(
					snapshot.default,
					// `pools` holds exactly one resolved pool per entry, in `poolTokens` order.
					entries
						.map(({ name }, index) => [name, pools[index] as RawPool] as const)
						.filter(([name]) => name !== snapshot.isolated?.connection),
					ownership,
				);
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

	const isolated = snapshot.isolated;

	const entry = entries.find(({ name }) => name === isolated?.connection);

	if (isolated && entry) {
		const managerToken = createServiceToken<DatabaseManager>('core.database.isolated.manager');

		declarations.push(
			service(managerToken, {
				lifetime: 'application',
				// The ordinary manager validates that no public/private resources alias.
				dependencies: [DATABASE_MANAGER_TOKEN, DATABASE_OWNERSHIP_TOKEN, entry.token] as const,
				create: (_ordinary, ownership, pool) =>
					new DatabaseManager(isolated.connection, [[isolated.connection, pool]], ownership),
			}),
			service(isolated.token, {
				lifetime: 'execution',
				dependencies: [
					managerToken,
					preparedToken,
					CORE_EXECUTION_CONTEXT_TOKEN,
					CORE_EXECUTION_OPERATIONS_TOKEN,
					CORE_EXECUTION_OWNERSHIP_TOKEN,
				] as const,
				create: (manager, prepared, context, operations, ownership) =>
					createDatabaseSession(manager, context, operations, ownership, prepared),
			}),
		);
	}

	return Object.freeze(declarations);
}

export type { DatabaseConnectionOptions, DatabaseDefinition };
export { createDatabaseBindings };
