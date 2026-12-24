import type { MetadataPorts } from './persistenceContracts';

/**
 * Runs one request's `authenticate` and `memberships` calls, in one transaction when the
 * credential allows it.
 */
export type SharedLookups = <T>(request: Request, lookups: () => Promise<T>) => Promise<T>;

// Keyed by the exact ports object: ports an application builds around these ones, with a guard
// or lookup of its own, are not registered, so their lookups each open their own transaction.
const shared = new WeakMap<MetadataPorts, SharedLookups>();

export function shareIdentityLookups(ports: MetadataPorts, together: SharedLookups): void {
	shared.set(Object.freeze(ports), together);
}

export function sharedIdentityLookups(ports: MetadataPorts): SharedLookups | undefined {
	return shared.get(ports);
}
