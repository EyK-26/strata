import type { RegisteredRoute } from '../../src/core/openapi/registeredRoute';
import { routeLabels } from '../../src/core/openapi/routeLabels';

/** What the route security inventory keeps of one compiled route. */
export function inventoryLine(
	entry: RegisteredRoute,
	probe: unknown,
	openApi: Record<string, unknown>,
): Record<string, unknown> {
	const { handler, options } = (probe ?? {}) as { handler?: string; options?: unknown };

	return {
		...(handler ? { handler } : {}),
		labels: routeLabels(entry.record),
		...(entry.implicitHead ? { implicitHead: true } : {}),
		...(entry.record?.model?.open ? { open: true } : {}),
		...(options ? { options } : {}),
		...(entry.record?.credentials ? { credentials: entry.record.credentials } : {}),
		...(Object.keys(openApi).length ? { openApi } : {}),
	};
}
