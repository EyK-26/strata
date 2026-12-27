/** What the rate limits of an application count in. */

import type { ResourceSpec } from '#core/contracts/application';
import {
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	type SharedThrottleStore,
} from '#core/contracts/serviceTokens';
import { resourceService } from '#core/contracts/services';
import type { ThrottleStore } from '#core/http/throttleMiddleware';

/** One store for every limit, opened by the first that counts and closed with the application. */
function throttleStoreResource(): ResourceSpec<SharedThrottleStore> {
	let store: ThrottleStore | undefined;

	let closed = false;

	return {
		name: 'http.throttle-store',
		open: () => ({
			ok: true,
			value: Object.freeze({
				get closed() {
					return closed;
				},
				resolve(create: () => ThrottleStore) {
					if (!store) {
						if (closed) {
							throw new Error('Cannot create a throttle store on a disposed application.');
						}

						store = create();
					}

					return store;
				},
				clear: () => store?.clear?.(),
			}),
		}),
		close: () => {
			closed = true;
			store?.dispose();
		},
	};
}

export const throttleStoreService = resourceService(CORE_HTTP_THROTTLE_STORE_TOKEN, {
	create: throttleStoreResource,
});
