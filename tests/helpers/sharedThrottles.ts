import type { SharedThrottleStore } from '#core/contracts/serviceTokens';
import type { ThrottleStore } from '#core/http/throttleMiddleware';

/** What the limits of one application count in: `store`, or the one the first of them creates. */
export function sharedThrottles(
	store?: ThrottleStore,
): SharedThrottleStore & { readonly created: readonly ThrottleStore[]; close(): void } {
	const created: ThrottleStore[] = [];

	let current = store;

	let closed = false;

	return {
		created,
		get closed() {
			return closed;
		},
		resolve(create) {
			if (!current) {
				current = create();
				created.push(current);
			}

			return current;
		},
		clear: () => current?.clear?.(),
		close() {
			closed = true;

			for (const own of created) {
				own.dispose();
			}
		},
	};
}
