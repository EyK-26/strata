import type { BusinessRouteHandler } from './persistenceContracts';
import { inheritRouteRequestPolicy } from './requestPolicy';

/** All three internal issuers provide the owned entry adapter; inert/native values stay intact. */
function enterModuleRoutes(
	routes: Record<string, unknown>,
	enter: (callback: BusinessRouteHandler) => unknown,
): Record<string, unknown> {
	const wrapped: Record<string, unknown> = {};

	/**
	 * The one boundary between untyped route maps and business handlers; inert values pass
	 * through unchanged. Module route maps are `AppRouteMap` values (user-authored and untyped):
	 * the route compiler has already proven each executable entry is a function, but a function's
	 * parameter contract cannot be checked at runtime, so the business-handler signature is taken
	 * on trust here and enforced by `enter`.
	 * Static `Response` routes also pass through: `instanceof Response` narrows to the Node lib's
	 * `Response`, which the Bun `Response` in the handler signature does not accept.
	 */
	const enterCallback = (callback: unknown): unknown =>
		typeof callback === 'function'
			? inheritRouteRequestPolicy(callback, enter(callback as BusinessRouteHandler))
			: callback;

	for (const [path, value] of Object.entries(routes)) {
		if (value instanceof Response) {
			const methods: Record<string, unknown> = {};

			for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
				methods[method] = enterCallback(() => value.clone());
			}

			wrapped[path] = methods;
			continue;
		}

		if (typeof value === 'function') {
			wrapped[path] = enterCallback(value);
			continue;
		}

		if (value && typeof value === 'object' && !Array.isArray(value)) {
			const entries = Object.entries(value);

			if (
				entries.some(([, handler]) => typeof handler === 'function' || handler instanceof Response)
			) {
				wrapped[path] = Object.fromEntries(
					entries.map(([method, handler]) => {
						const callback = handler instanceof Response ? () => handler.clone() : handler;

						return [method, enterCallback(callback)];
					}),
				);
				continue;
			}
		}

		// Opaque native SDK values (files, HTML bundles and directory options) retain identity.
		wrapped[path] = value;
	}

	return wrapped;
}

export { enterModuleRoutes };
