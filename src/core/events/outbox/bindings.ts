import type { PersistenceInvocation } from '../../contracts/persistence';
import { service } from '../../contracts/services';
import { createServiceToken } from '../../contracts/token';
import { DATABASE_OWNERSHIP_TOKEN } from '../../database/ormInternal';

import { SqlOutbox } from './sqlOutbox';
import { listenerSnapshot, positiveInteger } from './support';
import { ownerBrand } from './types';
import type { SqlOutboxBindingOptions, SqlOutboxBindings, SqlOutboxOwner } from './types';

function outboxOwner(
	app: object,
	configuredPool: object,
	invoke: PersistenceInvocation,
): SqlOutboxOwner {
	const owner: SqlOutboxOwner = { app, configuredPool, invoke, [ownerBrand]: {} };

	Object.defineProperty(owner, ownerBrand, {
		value: owner,
		enumerable: false,
		writable: false,
		configurable: false,
	});

	return Object.freeze(owner);
}

function createSqlOutboxBindings(options: SqlOutboxBindingOptions): SqlOutboxBindings {
	const captured = { ...options };

	if (
		!options ||
		typeof captured.invoke !== 'function' ||
		typeof captured.connection !== 'string' ||
		!captured.connection.trim() ||
		typeof captured.workspaces !== 'boolean'
	) {
		throw new TypeError('Explicit outbox owner, connection and workspaces are required.');
	}

	const operations = captured.operations === undefined ? undefined : { ...captured.operations };

	if (
		operations &&
		(typeof operations.invoke !== 'function' ||
			typeof operations.connection !== 'string' ||
			!operations.connection.trim() ||
			operations.connection === captured.connection)
	) {
		throw new TypeError('Outbox operations require an invoker and a distinct connection.');
	}

	if (captured.workspaces && !operations) {
		throw new TypeError('An outbox with workspaces requires a distinct operations connection.');
	}

	const snapshot = Object.freeze({
		...captured,
		operations: operations ? Object.freeze(operations) : undefined,
		listeners: listenerSnapshot(captured.listeners),
	});

	const leaseMs = positiveInteger(snapshot.leaseMs ?? 60_000, 'leaseMs');

	if (leaseMs < 30) {
		throw new Error('leaseMs must be at least 30 milliseconds.');
	}

	positiveInteger(snapshot.maxAttempts ?? 5, 'maxAttempts');
	positiveInteger(snapshot.retryDelayMs ?? 1000, 'retryDelayMs');
	positiveInteger(snapshot.maxPayloadBytes ?? 65_536, 'maxPayloadBytes');
	const token = createServiceToken<SqlOutbox>('core.outbox.coordinator');

	const declaration = service(token, {
		lifetime: 'application',
		dependencies: [DATABASE_OWNERSHIP_TOKEN] as const,
		create: (ownership) => {
			const configuredPool = ownership.connections[snapshot.connection];

			if (!configuredPool) {
				throw new Error('Outbox connection is not configured.');
			}

			const operationsPool = snapshot.operations
				? ownership.connections[snapshot.operations.connection]
				: undefined;

			if (snapshot.operations && !operationsPool) {
				throw new Error('Outbox operations connection is not configured.');
			}

			const coordinationPool = operationsPool ?? configuredPool;

			if (snapshot.workspaces && coordinationPool.max !== undefined && coordinationPool.max < 2) {
				throw new Error(
					'Outbox workers with workspaces require at least two configured connections.',
				);
			}

			const owner = outboxOwner(ownership.app, configuredPool, snapshot.invoke);

			const operationsOwner =
				snapshot.operations && operationsPool
					? outboxOwner(ownership.app, operationsPool, snapshot.operations.invoke)
					: undefined;

			return new SqlOutbox({ ...snapshot, owner, operationsOwner });
		},
	});

	return Object.freeze({ token, services: Object.freeze([declaration]) });
}

export { createSqlOutboxBindings };
