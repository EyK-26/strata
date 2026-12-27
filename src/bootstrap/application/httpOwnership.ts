/** What HTTP kernels, health probes and rate limits hold until the application stops. */

import type { ResourceSpec } from '#core/contracts/application';
import {
	CORE_HTTP_CLEANUP_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	LOGGER_TOKEN,
	type SharedThrottleStore,
} from '#core/contracts/serviceTokens';
import { resourceService } from '#core/contracts/services';
import type { ThrottleStore } from '#core/http/throttleMiddleware';

/** Every HTTP kernel of one application counts against the same store, closed with the application. */
function throttleStoreResource(): ResourceSpec<SharedThrottleStore> {
	let store: ThrottleStore | undefined;

	let closed = false;

	return {
		name: 'http.throttle-store',
		open: () => ({
			ok: true,
			value: Object.freeze({
				resolve(create: () => ThrottleStore) {
					if (!store) {
						if (closed) {
							throw new Error('Cannot create a throttle store on a disposed application.');
						}

						store = create();
					}

					return store;
				},
			}),
		}),
		close: () => {
			closed = true;
			store?.dispose();
		},
	};
}

/** Runs what was registered once, newest first, and every one of them even when one fails. */
function cleanupResource(): ResourceSpec<(cleanup: () => void | Promise<void>) => void> {
	const cleanups: Array<() => void | Promise<void>> = [];

	let closed = false;

	return {
		name: 'http.cleanup',
		open: () => ({
			ok: true,
			value: (cleanup) => {
				if (closed) {
					throw new Error('Cannot register cleanup on a disposed application.');
				}

				cleanups.push(cleanup);
			},
		}),
		async close() {
			closed = true;
			const errors: unknown[] = [];

			for (const cleanup of cleanups.splice(0).reverse()) {
				try {
					await cleanup();
				} catch (error) {
					errors.push(error);
				}
			}

			if (errors.length) {
				throw new AggregateError(errors, 'HTTP cleanup failed.');
			}
		},
	};
}

export const httpOwnershipServices = Object.freeze([
	// Both close before the logger, which they can still write to.
	resourceService(CORE_HTTP_THROTTLE_STORE_TOKEN, {
		dependencies: [LOGGER_TOKEN],
		create: throttleStoreResource,
	}),
	// Cleanups close before the store their throttles count in.
	resourceService(CORE_HTTP_CLEANUP_TOKEN, {
		dependencies: [CORE_HTTP_THROTTLE_STORE_TOKEN, LOGGER_TOKEN],
		create: cleanupResource,
	}),
]);
