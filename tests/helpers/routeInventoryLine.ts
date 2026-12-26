import type { RegisteredRoute } from '../../src/core/openapi/registeredRoute';

/** What the route security inventory keeps of one compiled route. */
export function inventoryLine(
	entry: RegisteredRoute,
	probe: unknown,
	openApi: Record<string, unknown>,
): Record<string, unknown> {
	const { handler, options } = (probe ?? {}) as { handler?: string; options?: unknown };

	return {
		...(handler ? { handler } : {}),
		labels: entry.middleware,
		...(entry.implicitHead ? { implicitHead: true } : {}),
		...(entry.model?.open ? { open: true } : {}),
		...(options ? { options } : {}),
		...(entry.credentials ? { credentials: entry.credentials } : {}),
		...(Object.keys(openApi).length ? { openApi } : {}),
	};
}
