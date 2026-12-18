import type {
	AppRouteCallback,
	AppRouteEntry,
	AppRouteMap,
	AppRouteMethod,
} from '@getstrata/core/contracts/di';

import type { BusinessRouteHandler } from './persistenceContracts';
import { inheritRouteRequestPolicy } from './requestPolicy';
import { classifyRouteValue, readCompiledRoutePlan } from './routeCompiler';
import { isRouteCallback, isRouteMethod, isRouteMethodMap } from './routeValues';

/**
 * All three internal issuers provide the owned entry adapter; inert/native values stay intact.
 * A compiled map's values are already classified. Any other map's values are classified as the
 * route compiler classifies them, so a value it would reject is rejected before any wrapping.
 */
function enterModuleRoutes(
	routes: Readonly<Record<string, unknown>>,
	enter: (callback: BusinessRouteHandler) => AppRouteCallback,
): AppRouteMap {
	const wrapped: Record<string, AppRouteEntry> = {};

	/**
	 * The one boundary between route callbacks and business handlers. The classifier has proven
	 * each executable entry is a function, but a function's parameter contract cannot be checked
	 * at runtime, so the business-handler signature is taken on trust here and enforced by `enter`.
	 * Static replies arrive as `() => response.clone()`, whose lib `Response` is not Bun's.
	 */
	const enterCallback = (callback: unknown): AppRouteCallback =>
		inheritRouteRequestPolicy(callback, enter(callback as BusinessRouteHandler));

	const compiled = readCompiledRoutePlan(routes)?.routes;

	const entries: [string, AppRouteEntry][] = compiled
		? Object.entries(compiled)
		: Object.entries(routes).map(([path, value]) => [
				path,
				classifyRouteValue(value, path, path).handler,
			]);

	for (const [path, handler] of entries) {
		if (isRouteCallback(handler)) {
			wrapped[path] = enterCallback(handler);
			continue;
		}

		if (isRouteMethodMap(handler)) {
			const methods: { [Method in AppRouteMethod]?: AppRouteCallback } = {};

			// Static replies become callbacks so every method enters the owned adapter.
			for (const [method, entry] of Object.entries(handler)) {
				if (isRouteMethod(method) && entry !== undefined) {
					methods[method] = enterCallback(isRouteCallback(entry) ? entry : () => entry.clone());
				}
			}

			wrapped[path] = methods;
			continue;
		}

		// Opaque native SDK values (files, HTML bundles and directory options) and `false`.
		wrapped[path] = handler;
	}

	return wrapped;
}

export { enterModuleRoutes };
