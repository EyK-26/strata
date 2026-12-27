import { markFrameworkAuthority } from '../contracts/handlerScope';

import type { RawPool } from './driverPorts';
import { PersistenceError } from './errors';
import type { DatabaseOwnership } from './ormInternal';

/** Resource-free immutable assembly over one application-owned pool. */
class DatabaseManager {
	constructor(
		readonly pool: RawPool,
		private readonly name: 'main' | 'operations',
		private readonly ownership: DatabaseOwnership,
	) {
		markFrameworkAuthority(this);
		markFrameworkAuthority(pool);
		Object.freeze(this);
	}

	configuredPool(pool: RawPool): object {
		const identity = pool === this.pool ? this.ownership.connections[this.name] : undefined;

		if (!identity) {
			throw new PersistenceError('DATABASE_CONFIG_INVALID');
		}

		return identity;
	}
}

export { DatabaseManager };
