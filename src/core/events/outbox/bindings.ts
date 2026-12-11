import { service } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';

import { DATABASE_OWNERSHIP_TOKEN } from '#strata-orm-internal';

import { SqlOutbox } from './sqlOutbox';
import { listenerSnapshot, positiveInteger } from './support';
import { ownerBrand } from './types';
import type { SqlOutboxBindingOptions, SqlOutboxBindings, SqlOutboxOwner } from './types';

function createSqlOutboxBindings(options: SqlOutboxBindingOptions): SqlOutboxBindings {
	const captured = { ...options };

	if (
		!options ||
		typeof captured.invoke !== 'function' ||
		typeof captured.connection !== 'string' ||
		!captured.connection.trim() ||
		!['none', 'column', 'rls'].includes(captured.tenancy)
	) {
		throw new TypeError('Explicit outbox owner, connection and tenancy are required.');
	}

	const snapshot = Object.freeze({ ...captured, listeners: listenerSnapshot(captured.listeners) });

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

			if (
				snapshot.tenancy === 'rls' &&
				(configuredPool.driver !== 'pgsql' ||
					(configuredPool.max !== undefined && configuredPool.max < 2))
			) {
				throw new Error(
					'RLS outbox workers require PostgreSQL with at least two configured connections.',
				);
			}

			// The placeholder brand is replaced below by a non-enumerable, read-only self-reference.
			const owner: SqlOutboxOwner = {
				app: ownership.app,
				configuredPool,
				invoke: snapshot.invoke,
				[ownerBrand]: {},
			};

			Object.defineProperty(owner, ownerBrand, {
				value: owner,
				enumerable: false,
				writable: false,
				configurable: false,
			});

			return new SqlOutbox({ ...snapshot, owner: Object.freeze(owner) });
		},
	});

	return Object.freeze({ token, services: Object.freeze([declaration]) });
}

export { createSqlOutboxBindings };
