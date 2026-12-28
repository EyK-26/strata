import type { PersistenceInvocation } from '../../contracts/persistence';
import { service } from '../../contracts/services';
import { createServiceToken } from '../../contracts/token';
import { DATABASE_OWNERSHIP_TOKEN } from '../../database/ormInternal';

import { SqlOutbox } from './sqlOutbox';
import { listenerSnapshot } from './support';
import type { SqlOutboxBindingOptions, SqlOutboxBindings } from './types';

function createSqlOutboxBindings({
	connection,
	invoke,
	operations: given,
	listeners: declared,
	...options
}: SqlOutboxBindingOptions): SqlOutboxBindings {
	const operations = given && { ...given };

	if (options.workspaces && (!operations || operations.connection === connection)) {
		throw new TypeError('An outbox with workspaces requires a distinct operations connection.');
	}

	const listeners = listenerSnapshot(declared);

	const token = createServiceToken<SqlOutbox>('core.outbox.coordinator');

	const declaration = service(token, {
		lifetime: 'application',
		dependencies: [DATABASE_OWNERSHIP_TOKEN] as const,
		create: (ownership) => {
			const ownerOf = (name: string, run: PersistenceInvocation) => {
				const configuredPool = ownership.connections[name];

				if (!configuredPool) {
					throw new Error(`The outbox connection "${name}" is not configured.`);
				}

				return { app: ownership.app, configuredPool, invoke: run };
			};

			const owner = ownerOf(connection, invoke);

			const coordinator = operations ? ownerOf(operations.connection, operations.invoke) : owner;

			const { max } = coordinator.configuredPool;

			if (options.workspaces && max !== undefined && max < 2) {
				throw new Error(
					'Outbox workers with workspaces require at least two configured connections.',
				);
			}

			return new SqlOutbox({ ...options, listeners, owner, coordinator });
		},
	});

	return Object.freeze({ token, services: Object.freeze([declaration]) });
}

export { createSqlOutboxBindings };
